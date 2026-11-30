import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeBasePath, parseServerUrl } from "./security";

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

export class TokenStore {
	private memoryToken: string | null = null;
	private serverConfig: PersistedServerConfig = { origin: "", basePath: "/" };
	private readonly storageStatus: StorageStatus;

	constructor(
		private readonly userDataDir: string,
		private readonly safeStorage: SafeStorageAdapter,
		private readonly options: {
			platform?: NodeJS.Platform;
			forcedBackend?: string;
			initialServerUrl?: string;
		} = {},
	) {
		const platform = options.platform ?? process.platform;
		const backend =
			options.forcedBackend ??
			(platform === "linux" ? (safeStorage.getSelectedStorageBackend?.() ?? "basic_text") : "keychain");
		const encryptedAvailable = safeStorage.isEncryptionAvailable() && backend !== "basic_text";
		this.storageStatus = encryptedAvailable
			? { persistenceRefused: false, backend }
			: {
					persistenceRefused: true,
					storageWarning:
						"OS encrypted credential storage is unavailable (basic_text). Your sign-in will stay in memory for this session only.",
					backend,
				};
		(globalThis as Record<string, unknown>).__pikaPersistedPlaintextToken = false;
	}

	getStorageStatus(): StorageStatus {
		return { ...this.storageStatus };
	}

	getServerConfig(): PersistedServerConfig {
		return { ...this.serverConfig };
	}

	getServerUrl(): string {
		if (!this.serverConfig.origin) return "";
		return this.serverConfig.basePath === "/"
			? this.serverConfig.origin
			: `${this.serverConfig.origin}${this.serverConfig.basePath}`;
	}

	getToken(): string | null {
		return this.memoryToken;
	}

	hasToken(): boolean {
		return Boolean(this.memoryToken);
	}

	load(): void {
		const configPath = join(this.userDataDir, SERVER_CONFIG_FILE);
		if (existsSync(configPath)) {
			try {
				const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<PersistedServerConfig>;
				if (typeof raw.origin === "string" && raw.origin) {
					const parsed = parseServerUrl(
						raw.basePath && raw.basePath !== "/" ? `${raw.origin}${raw.basePath}` : raw.origin,
					);
					if (parsed.ok) {
						this.serverConfig = {
							origin: parsed.origin,
							basePath: parsed.basePath,
							...(typeof raw.clientName === "string" && raw.clientName ? { clientName: raw.clientName } : {}),
						};
					}
				}
			} catch {
				// Ignore corrupt non-secret server config.
			}
		}

		if (this.options.initialServerUrl) {
			const envParsed = parseServerUrl(this.options.initialServerUrl);
			if (envParsed.ok) {
				this.serverConfig = {
					origin: envParsed.origin,
					basePath: envParsed.basePath,
					...(this.serverConfig.clientName ? { clientName: this.serverConfig.clientName } : {}),
				};
			}
		}

		if (this.storageStatus.persistenceRefused) {
			this.memoryToken = null;
			(globalThis as Record<string, unknown>).__pikaPersistedPlaintextToken = false;
			return;
		}

		const credPath = join(this.userDataDir, CREDENTIAL_FILE);
		if (!existsSync(credPath)) {
			this.memoryToken = null;
			return;
		}

		try {
			const encrypted = readFileSync(credPath);
			const decrypted = this.safeStorage.decryptString(encrypted);
			const parsed = JSON.parse(decrypted) as Partial<EncryptedCredentialPayload>;
			if (typeof parsed.token !== "string" || !parsed.token.startsWith("pko_")) {
				this.memoryToken = null;
				return;
			}
			if (typeof parsed.serverUrl === "string" && parsed.serverUrl) {
				const credServer = parseServerUrl(parsed.serverUrl);
				if (credServer.ok) {
					if (!this.serverConfig.origin) {
						this.serverConfig = {
							origin: credServer.origin,
							basePath: credServer.basePath,
							...(this.serverConfig.clientName ? { clientName: this.serverConfig.clientName } : {}),
						};
					} else if (credServer.serverUrl !== this.getServerUrl()) {
						// Token belongs to a different server URL/basePath than currently configured.
						this.memoryToken = null;
						return;
					}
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
		const nextServerUrl = normalizedBase === "/" ? next.origin : `${next.origin}${normalizedBase}`;
		this.serverConfig = {
			origin: next.origin,
			basePath: normalizedBase,
			...(next.clientName ? { clientName: next.clientName } : {}),
		};
		if (prevServerUrl && prevServerUrl !== nextServerUrl) {
			this.clearToken();
		}
		this.persistServerConfig();
	}

	setToken(token: string, serverUrl = this.getServerUrl()): void {
		this.memoryToken = token;
		(globalThis as Record<string, unknown>).__pikaPersistedPlaintextToken = false;
		if (this.storageStatus.persistenceRefused) {
			// Refuse disk write when OS encryption is unavailable / basic_text.
			return;
		}
		mkdirSync(this.userDataDir, { recursive: true });
		const payload: EncryptedCredentialPayload = { serverUrl, token };
		const encrypted = this.safeStorage.encryptString(JSON.stringify(payload));
		const credPath = join(this.userDataDir, CREDENTIAL_FILE);
		writeFileSync(credPath, encrypted, { mode: 0o600 });
		try {
			chmodSync(credPath, 0o600);
		} catch {
			// Ignore chmod errors on non-POSIX filesystems.
		}
	}

	clearToken(): void {
		this.memoryToken = null;
		(globalThis as Record<string, unknown>).__pikaPersistedPlaintextToken = false;
		const credPath = join(this.userDataDir, CREDENTIAL_FILE);
		if (existsSync(credPath)) {
			rmSync(credPath, { force: true });
		}
	}

	private persistServerConfig(): void {
		mkdirSync(this.userDataDir, { recursive: true });
		const configPath = join(this.userDataDir, SERVER_CONFIG_FILE);
		// Never store token/secret fields in server-config.json.
		const safePayload: PersistedServerConfig = {
			origin: this.serverConfig.origin,
			basePath: this.serverConfig.basePath,
			...(this.serverConfig.clientName ? { clientName: this.serverConfig.clientName } : {}),
		};
		writeFileSync(configPath, JSON.stringify(safePayload, null, 2), { encoding: "utf8", mode: 0o600 });
	}
}
