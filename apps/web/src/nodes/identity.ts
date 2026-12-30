import { indexedDbName } from "../lib/storage";
import { exportIdentity, fingerprint, generateIdentity, type Identity, importIdentity, type StoredIdentity } from "./contract";

/** A node key the user confirmed (NODE.md, "Enrolment" step 4). */
export interface PinnedNode {
	node: string;
	/** The node key's full fingerprint, compared in full. */
	fingerprint: string;
	/** The node key's SPKI (base64url), as its `hs2` carried it. */
	publicKey: string;
	/** The node's name when it was pinned, for display. */
	name: string;
	/** Set when pinned via pair-v2 Connect or explicit Settings rename so server renames do not silently overwrite the shown name. */
	nameLocked?: boolean;
	/** Set when the authenticated node reported this browser removed/not allowed; suppresses background auto-connect until re-paired. */
	removed?: boolean;
	pinnedAt: number;
}

/** Where this browser profile keeps its client identity and its node pins. */
export interface KeyStore {
	loadIdentity(): Promise<Identity | undefined>;
	saveIdentity(identity: Identity): Promise<void>;
	/** Fallback for browsers (e.g. WebKit builds without CryptoKey structured clone) when `saveIdentity` throws `DataCloneError`. */
	savePortableIdentity?(stored: StoredIdentity): Promise<void>;
	pins(): Promise<PinnedNode[]>;
	pin(pin: PinnedNode): Promise<void>;
	unpin(node: string): Promise<void>;
}

/** WebCrypto exists only in a secure context (https, or http on localhost). */
export function webCryptoAvailable(): boolean {
	return typeof globalThis.crypto?.subtle?.generateKey === "function";
}

function isDataCloneError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "DataCloneError";
}

function isStoredIdentity(raw: unknown): raw is StoredIdentity {
	return (
		typeof raw === "object" &&
		raw !== null &&
		(raw as { version?: unknown }).version === 1 &&
		typeof (raw as { publicKey?: unknown }).publicKey === "string" &&
		typeof (raw as { privateKey?: unknown }).privateKey === "object" &&
		(raw as { privateKey?: unknown }).privateKey !== null
	);
}

/**
 * The client identity (NODE.md, "Security model"): loaded, or made once with a non-extractable private key. A stored
 * key that is extractable, or whose fingerprint does not match its public key, is refused rather than used.
 */
export async function clientIdentity(store: KeyStore): Promise<Identity> {
	const stored = await store.loadIdentity();
	if (stored) return checked(stored);
	const identity = await generateIdentity();
	if (identity.privateKey.extractable) throw new Error("WebCrypto made an extractable client key.");
	try {
		await store.saveIdentity(identity);
	} catch (cause) {
		// Another tab saved its key first: use that one, so the profile keeps one identity.
		const winner = await store.loadIdentity();
		if (winner) return checked(winner);
		// WebKit builds that cannot structured-clone CryptoKey into IndexedDB throw DataCloneError; fall back to
		// storing a portable JWK StoredIdentity and re-importing it as a non-extractable CryptoKey in memory.
		if (isDataCloneError(cause) && store.savePortableIdentity) {
			const portable = await exportIdentity(await generateIdentity({ extractable: true }));
			try {
				await store.savePortableIdentity(portable);
			} catch (portableCause) {
				const raceWinner = await store.loadIdentity();
				if (!raceWinner) throw portableCause;
				return checked(raceWinner);
			}
			return checked(await importIdentity(portable));
		}
		throw cause;
	}
	return identity;
}

async function checked(stored: Identity): Promise<Identity> {
	if (stored.privateKey.extractable) throw new Error("The stored client key is extractable; refusing to use it.");
	if ((await fingerprint(stored.spki)) !== stored.fingerprint)
		throw new Error("The stored client key's fingerprint does not match its public key.");
	return stored;
}

const DB_VERSION = 1;
const IDENTITY = "identity";
const PINS = "pins";
const CLIENT_KEY = "client";

function promised<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
	});
}

/**
 * IndexedDB keeps `CryptoKey` objects by structured clone, so the private key never leaves WebCrypto as bytes: the
 * stored object is the same non-extractable key.
 */
export class IndexedDbKeyStore implements KeyStore {
	#db: Promise<IDBDatabase> | undefined;
	readonly dbName: string;

	constructor(dbName: string = indexedDbName()) {
		this.dbName = dbName;
	}

	#open(): Promise<IDBDatabase> {
		if (!this.#db) {
			const pending: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
				let failed = false;
				const request = indexedDB.open(this.dbName, DB_VERSION);
				request.onupgradeneeded = () => {
					const db = request.result;
					if (!db.objectStoreNames.contains(IDENTITY)) db.createObjectStore(IDENTITY);
					if (!db.objectStoreNames.contains(PINS)) db.createObjectStore(PINS, { keyPath: "node" });
				};
				request.onsuccess = () => {
					const db = request.result;
					if (failed) {
						db.close?.();
						return;
					}
					db.onclose = () => {
						if (this.#db === pending) this.#db = undefined;
					};
					db.onversionchange = () => {
						db.close?.();
						if (this.#db === pending) this.#db = undefined;
					};
					resolve(db);
				};
				request.onerror = () => {
					failed = true;
					reject(request.error ?? new Error("IndexedDB failed to open"));
				};
				request.onblocked = () => {
					failed = true;
					reject(new Error("IndexedDB is blocked by another tab"));
				};
			}).catch((error) => {
				if (this.#db === pending) this.#db = undefined;
				throw error;
			});
			this.#db = pending;
		}
		return this.#db;
	}

	async #store(name: string, mode: IDBTransactionMode): Promise<IDBObjectStore> {
		return (await this.#open()).transaction(name, mode).objectStore(name);
	}

	async loadIdentity(): Promise<Identity | undefined> {
		const raw = await promised((await this.#store(IDENTITY, "readonly")).get(CLIENT_KEY));
		if (raw === undefined) return undefined;
		if (isStoredIdentity(raw)) return importIdentity(raw);
		return raw as Identity;
	}

	async saveIdentity(identity: Identity): Promise<void> {
		const record: Identity = {
			publicKey: identity.publicKey,
			privateKey: identity.privateKey,
			spki: identity.spki,
			fingerprint: identity.fingerprint,
		};
		await promised((await this.#store(IDENTITY, "readwrite")).add(record, CLIENT_KEY));
	}

	async savePortableIdentity(stored: StoredIdentity): Promise<void> {
		await promised((await this.#store(IDENTITY, "readwrite")).add(stored, CLIENT_KEY));
	}

	async pins(): Promise<PinnedNode[]> {
		return (await promised((await this.#store(PINS, "readonly")).getAll())) as PinnedNode[];
	}

	async pin(pin: PinnedNode): Promise<void> {
		await promised((await this.#store(PINS, "readwrite")).put(pin));
	}

	async unpin(node: string): Promise<void> {
		await promised((await this.#store(PINS, "readwrite")).delete(node));
	}
}

/** For tests, and nowhere else: keys and pins in memory. */
export class MemoryKeyStore implements KeyStore {
	identity: Identity | undefined;
	readonly pinned = new Map<string, PinnedNode>();

	async loadIdentity() {
		return this.identity;
	}
	async saveIdentity(identity: Identity) {
		this.identity = identity;
	}
	async pins() {
		return [...this.pinned.values()];
	}
	async pin(pin: PinnedNode) {
		this.pinned.set(pin.node, pin);
	}
	async unpin(node: string) {
		this.pinned.delete(node);
	}
}
