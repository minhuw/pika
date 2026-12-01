/**
 * The node's files: `config.json`, `identity.json`, `clients.json` (allowlist), and `pending.json` (enrolments).
 * Every file is mode 0600 and written atomically. A file that exists but does not parse is an error, never empty.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { exportIdentity, generateIdentity, importIdentity, type Identity, type StoredIdentity } from "@pika/protocol/crypto";
import { writeAtomic, type Paths } from "./paths.ts";
import {
    isAbsolutePath, isCheckoutId, isCheckoutName, isCheckoutSettings, LIMITS, matchFingerprint, timing,
    type CheckoutSettings, type ClientKey, type ClientsFile, type PendingClient,
} from "@pika/protocol/protocol";

export interface ServerConfig { url: string; credential: string }
export interface Config {
    version: 1;
    server?: ServerConfig;
    roots?: string[];
    /** Checkouts added by hand (`checkout.add`): real paths of main worktrees, bare repositories, or folders. */
    checkouts?: string[];
    /** Checkout ids taken off the list (`checkout.hide`). */
    hiddenCheckouts?: string[];
    /** Checkout id → the name `checkout.update` gave it. */
    checkoutNames?: Record<string, string>;
    /** Checkout id → its settings (`checkout.update`). */
    checkoutSettings?: Record<string, CheckoutSettings>;
    /** Explicit `pi` binary path for managed `agent.*` processes. */
    piPath?: string;
}

export const CREDENTIAL = /^pkn_[A-Za-z0-9_-]{43}$/;

function readJson(path: string): unknown {
    const text = readFileSync(path, "utf8");
    try { return JSON.parse(text) as unknown; }
    catch (error) { throw new Error(`${path} is not valid JSON: ${(error as Error).message}`); }
}

export function loadConfig(p: Paths): Config {
    if (!existsSync(p.config)) return { version: 1 };
    const parsed = readJson(p.config);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${p.config}: expected { "version": 1, ... }`);
    const raw = parsed as Record<string, unknown>;
    if (raw.version !== 1) throw new Error(`${p.config}: expected { "version": 1, ... }`);
    const config: Config = { version: 1 };
    if (raw.server !== undefined) {
        const { url, credential } = (raw.server && typeof raw.server === "object" ? raw.server : {}) as Partial<ServerConfig>;
        if (typeof url !== "string" || !/^https?:\/\/[^/]+/.test(url)) throw new Error(`${p.config}: server.url must be an http(s) URL`);
        if (typeof credential !== "string" || !CREDENTIAL.test(credential)) throw new Error(`${p.config}: server.credential must be a pkn_ node credential`);
        config.server = { url: url.replace(/\/+$/, ""), credential };
    }
    // The spike's `projects`, `hiddenProjects`, and `projectNames` are ignored (never released), and dropped on the next save.
    for (const key of ["roots", "checkouts"] as const) {
        const list = raw[key];
        if (list === undefined) continue;
        if (!Array.isArray(list) || !list.every((item): item is string => isAbsolutePath(item))) throw new Error(`${p.config}: ${key} must be a list of absolute paths`);
        config[key] = list;
    }
    if (raw.hiddenCheckouts !== undefined) {
        const list = raw.hiddenCheckouts;
        if (!Array.isArray(list) || !list.every((item): item is string => isCheckoutId(item))) throw new Error(`${p.config}: hiddenCheckouts must be a list of checkout ids`);
        config.hiddenCheckouts = list;
    }
    const byId = <T>(key: "checkoutNames" | "checkoutSettings", valid: (value: unknown) => boolean, what: string): Record<string, T> | undefined => {
        const map = raw[key];
        if (map === undefined) return undefined;
        if (!map || typeof map !== "object" || Array.isArray(map) || !Object.entries(map).every(([id, value]) => isCheckoutId(id) && valid(value))) {
            throw new Error(`${p.config}: ${key} must map checkout ids to ${what}`);
        }
        return { ...(map as Record<string, T>) };
    };
    const names = byId<string>("checkoutNames", isCheckoutName, "names");
    if (names) config.checkoutNames = names;
    const settings = byId<CheckoutSettings>("checkoutSettings", isCheckoutSettings, "settings");
    if (settings) config.checkoutSettings = settings;
    if (raw.piPath !== undefined) {
        if (typeof raw.piPath !== "string" || !isAbsolutePath(raw.piPath)) throw new Error(`${p.config}: piPath must be an absolute path`);
        config.piPath = raw.piPath;
    }
    return config;
}

export const saveConfig = (p: Paths, config: Config): void => writeAtomic(p.config, `${JSON.stringify(config, null, 2)}\n`);

/** The configured roots, defaulting to the home directory. */
export const roots = (config: Config): string[] => config.roots ?? [homedir()];

/** Loads the node identity, creating it on first use. */
export async function loadIdentity(p: Paths, create = true): Promise<Identity> {
    if (existsSync(p.identity)) return importIdentity(readJson(p.identity) as StoredIdentity);
    if (!create) throw new Error(`no node identity at ${p.identity}; run \`pika-node start\` or \`pika-node identity\` first`);
    const identity = await generateIdentity({ extractable: true });
    writeAtomic(p.identity, `${JSON.stringify(await exportIdentity(identity))}\n`);
    // Reload so the in-memory private key is non-extractable from now on.
    return importIdentity(readJson(p.identity) as StoredIdentity);
}

// ---------------------------------------------------------------------------------------------------------------
// Allowlist and pending enrolments

export function readClients(p: Paths): ClientsFile {
    if (!existsSync(p.clients)) return { version: 1, clients: [] };
    const raw = readJson(p.clients) as ClientsFile;
    if (raw?.version !== 1 || !Array.isArray(raw.clients)) throw new Error(`${p.clients}: expected { "version": 1, "clients": [...] }`);
    return raw;
}

export function readPending(p: Paths, now = Date.now()): PendingClient[] {
    if (!existsSync(p.pending)) return [];
    const raw = readJson(p.pending) as { version?: number; pending?: PendingClient[] };
    if (raw?.version !== 1 || !Array.isArray(raw.pending)) throw new Error(`${p.pending}: expected { "version": 1, "pending": [...] }`);
    return raw.pending.filter(entry => now - entry.at < timing.pendingEnrolmentMs);
}

const writePending = (p: Paths, pending: PendingClient[]): void => writeAtomic(p.pending, `${JSON.stringify({ version: 1, pending }, null, 2)}\n`);
const writeClients = (p: Paths, file: ClientsFile): void => writeAtomic(p.clients, `${JSON.stringify(file, null, 2)}\n`);

/** Records a client that signed a valid `hs3` but is not allowed; the oldest entry goes first past the cap. */
export function addPending(p: Paths, entry: PendingClient): void {
    const pending = readPending(p, entry.at).filter(row => row.fingerprint !== entry.fingerprint);
    pending.push(entry);
    while (pending.length > LIMITS.maxPendingEnrolments) pending.shift();
    writePending(p, pending);
}

/** `pika-node clients add <prefix>`: moves the one matching pending entry into the allowlist. */
export function allowPending(p: Paths, prefix: string, now = Date.now()): ClientKey {
    const pending = readPending(p, now);
    const matches = matchFingerprint(prefix, pending.map(row => row.fingerprint));
    if (prefix.replace(/\s+/g, "").length < LIMITS.minFingerprintPrefix) throw new Error(`give at least ${LIMITS.minFingerprintPrefix} hex characters of the client fingerprint`);
    if (matches.length === 0) throw new Error("no pending client matches that fingerprint (pending entries expire after 10 minutes; connect again from the browser)");
    if (matches.length > 1) throw new Error("more than one pending client matches; give a longer prefix");
    const entry = pending.find(row => row.fingerprint === matches[0])!;
    const file = readClients(p);
    const key: ClientKey = { fingerprint: entry.fingerprint, publicKey: entry.publicKey, label: entry.label, addedAt: now };
    file.clients = [...file.clients.filter(row => row.fingerprint !== entry.fingerprint), key];
    writeClients(p, file);
    writePending(p, pending.filter(row => row.fingerprint !== entry.fingerprint));
    return key;
}

/** `pika-node clients remove <prefix>`: revokes the one matching allowed key. */
export function removeClient(p: Paths, prefix: string): ClientKey {
    const file = readClients(p);
    const matches = matchFingerprint(prefix, file.clients.map(row => row.fingerprint));
    if (matches.length === 0) throw new Error(`no allowed client matches that fingerprint (give at least ${LIMITS.minFingerprintPrefix} hex characters)`);
    if (matches.length > 1) throw new Error("more than one allowed client matches; give a longer prefix");
    const removed = file.clients.find(row => row.fingerprint === matches[0])!;
    file.clients = file.clients.filter(row => row !== removed);
    writeClients(p, file);
    return removed;
}

/** The allowlist as the daemon sees it, reloaded whenever `clients.json` changes (mtime, size, or inode). */
export class Allowlist {
    #p: Paths;
    #stamp = "";
    #allowed = new Set<string>();
    /** Why the file could not be read; every client is denied until it is fixed. */
    error: string | undefined;
    constructor(p: Paths) { this.#p = p; this.reload(); }

    /** Rereads the file when it changed; true when the set of keys may have changed. A broken file denies everyone. */
    reload(): boolean {
        let stamp = "absent";
        try {
            const stat = statSync(this.#p.clients);
            stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
        } catch { /* absent */ }
        if (stamp === this.#stamp) return false;
        this.#stamp = stamp;
        try {
            this.#allowed = new Set(readClients(this.#p).clients.map(row => row.fingerprint));
            this.error = undefined;
        } catch (error) {
            this.#allowed = new Set();
            this.error = (error as Error).message;
        }
        return true;
    }

    has(fingerprint: string): boolean { return this.#allowed.has(fingerprint); }
}
