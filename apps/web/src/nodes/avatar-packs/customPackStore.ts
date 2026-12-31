/**
 * Avatar pack preference + custom Magpie pack storage.
 *
 * Shared contract with the agent face renderers:
 * - Active pack preference lives in `localStorage` under `pika.avatarPackId`
 *   (`"model"` default, `"animals"`, `"desk-bots"`, `"scientists"`, or `"custom:<id>"`).
 * - Every active-pack change and every custom pack save/update/delete dispatches
 *   `window` CustomEvent `pika:avatar-pack-change` with `{ detail: { packId } }`.
 * - Custom packs live in IndexedDB database `pika-avatar-packs` v1, object store `packs`
 *   keyed by `id`, with a safe in-memory fallback when IndexedDB is unavailable.
 */
import packAnimalsUrl from "../../assets/avatar-packs/pack-animals.png";
import packBotsUrl from "../../assets/avatar-packs/pack-bots.png";
import packScientistsUrl from "../../assets/avatar-packs/pack-scientists.png";

export const AVATAR_PACK_STORAGE_KEY = "pika.avatarPackId";
export const AVATAR_PACK_CHANGE_EVENT = "pika:avatar-pack-change";
export const CUSTOM_PACK_PREFIX = "custom:";
export const CUSTOM_PACK_DB_NAME = "pika-avatar-packs";
export const CUSTOM_PACK_DB_VERSION = 1;
export const CUSTOM_PACK_STORE_NAME = "packs";
export const DEFAULT_AVATAR_PACK_ID = "model";

export type BuiltInAvatarPackId = "model" | "animals" | "desk-bots" | "scientists";

export interface BuiltInAvatarPack {
	id: BuiltInAvatarPackId;
	label: string;
	description: string;
	/** 640×640 5×5 sprite sheet URL, or `null` for the model-logo pack. */
	spriteUrl: string | null;
}

export const BUILT_IN_AVATAR_PACKS: readonly BuiltInAvatarPack[] = [
	{
		id: "model",
		label: "Model Logos",
		description: "Official model logos per agent",
		spriteUrl: null,
	},
	{
		id: "animals",
		label: "Warm-Paper Animals",
		description: "Warm-paper animal portraits",
		spriteUrl: packAnimalsUrl,
	},
	{
		id: "desk-bots",
		label: "Retro Desk-Bots",
		description: "Retro desktop robot sprites",
		spriteUrl: packBotsUrl,
	},
	{
		id: "scientists",
		label: "Famous Scientists",
		description: "Classic scientist portraits",
		spriteUrl: packScientistsUrl,
	},
];

export interface CustomAvatarPack {
	id: string;
	name: string;
	prompt: string;
	model: string;
	createdAt: number;
	updatedAt: number;
	sheetDataUrl: string;
	tileSubjects?: string[];
}

export type SaveCustomPackInput = Omit<CustomAvatarPack, "id" | "createdAt" | "updatedAt"> & {
	id?: string;
	createdAt?: number;
	updatedAt?: number;
};

const BUILT_IN_IDS: ReadonlySet<string> = new Set(BUILT_IN_AVATAR_PACKS.map((pack) => pack.id));
const memoryPacks = new Map<string, CustomAvatarPack>();
let dbPromise: Promise<IDBDatabase> | undefined;
let dbFactory: IDBFactory | undefined;
let memoryOnlyFactory: IDBFactory | undefined;

type PackBackend = { kind: "indexeddb"; db: IDBDatabase } | { kind: "memory" };

function storage(): Storage | undefined {
	try {
		return typeof localStorage !== "undefined" ? localStorage : undefined;
	} catch {
		return undefined;
	}
}

function dispatchPackChange(packId: string): void {
	if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
	const Ctor = typeof window.CustomEvent === "function" ? window.CustomEvent : typeof CustomEvent === "function" ? CustomEvent : undefined;
	if (!Ctor) return;
	window.dispatchEvent(new Ctor(AVATAR_PACK_CHANGE_EVENT, { detail: { packId } }));
}

export function isBuiltInAvatarPackId(value: string): value is BuiltInAvatarPackId {
	return BUILT_IN_IDS.has(value);
}

export function isCustomAvatarPackId(packId: string): boolean {
	return typeof packId === "string" && packId.trim().startsWith(CUSTOM_PACK_PREFIX);
}

export function customPackId(id: string): string {
	const trimmed = typeof id === "string" ? id.trim() : "";
	if (trimmed.startsWith(CUSTOM_PACK_PREFIX)) return trimmed;
	return `${CUSTOM_PACK_PREFIX}${trimmed}`;
}

/** Returns the stored record id for a `"custom:<id>"` (or raw non-built-in id) pack reference. */
export function customPackRecordId(packId: string): string | null {
	if (typeof packId !== "string") return null;
	const trimmed = packId.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith(CUSTOM_PACK_PREFIX)) {
		const id = trimmed.slice(CUSTOM_PACK_PREFIX.length).trim();
		return id.length > 0 ? id : null;
	}
	if (isBuiltInAvatarPackId(trimmed)) return null;
	return trimmed;
}

export function readActiveAvatarPackId(): string {
	const raw = storage()?.getItem(AVATAR_PACK_STORAGE_KEY)?.trim();
	return raw && raw.length > 0 ? raw : DEFAULT_AVATAR_PACK_ID;
}

export function setActiveAvatarPackId(packId: string): string {
	const normalized = typeof packId === "string" && packId.trim().length > 0 ? packId.trim() : DEFAULT_AVATAR_PACK_ID;
	try {
		storage()?.setItem(AVATAR_PACK_STORAGE_KEY, normalized);
	} catch {
		// Private browsing / disabled storage: keep the in-memory active id flowing to listeners.
	}
	dispatchPackChange(normalized);
	void preloadSafely(normalized);
	return normalized;
}

async function preloadSafely(packId: string): Promise<void> {
	try {
		await preloadAvatarPackImage(packId);
	} catch {
		// Preloading is best-effort; the sheet still loads when drawn.
	}
}

/** Best-effort preload of a built-in sprite sheet or custom pack sheet via `Image.decode()`. */
export async function preloadAvatarPackImage(packId: string): Promise<void> {
	const builtIn = BUILT_IN_AVATAR_PACKS.find((pack) => pack.id === packId);
	let src: string | null = builtIn?.spriteUrl ?? null;
	if (!src && customPackRecordId(packId)) src = await readCustomPackSheet(packId);
	if (!src || typeof Image === "undefined") return;
	const img = new Image();
	img.src = src;
	try {
		if (typeof img.decode === "function") await img.decode();
	} catch {
		// Decode failures do not block activation; the browser still caches the sheet.
	}
}

/** Subscribes to active pack changes and custom pack save/delete events. */
export function subscribeAvatarPackChange(listener: (packId: string) => void): () => void {
	if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
	const onCustom = (event: Event) => {
		const detail = (event as CustomEvent<{ packId?: string } | undefined>).detail;
		listener(typeof detail?.packId === "string" && detail.packId.length > 0 ? detail.packId : readActiveAvatarPackId());
	};
	const onStorage = (event: StorageEvent) => {
		if (event.key === AVATAR_PACK_STORAGE_KEY) listener(readActiveAvatarPackId());
	};
	window.addEventListener(AVATAR_PACK_CHANGE_EVENT, onCustom as EventListener);
	window.addEventListener("storage", onStorage);
	return () => {
		window.removeEventListener(AVATAR_PACK_CHANGE_EVENT, onCustom as EventListener);
		window.removeEventListener("storage", onStorage);
	};
}

export const readActivePackId = readActiveAvatarPackId;
export const getActiveAvatarPackId = readActiveAvatarPackId;
export const setActivePackId = setActiveAvatarPackId;
export const activateAvatarPack = setActiveAvatarPackId;
export const subscribeActiveAvatarPack = subscribeAvatarPackChange;

function idbFactory(): IDBFactory | undefined {
	try {
		return typeof indexedDB !== "undefined" ? indexedDB : undefined;
	} catch {
		return undefined;
	}
}

function openPackDb(factory: IDBFactory): Promise<IDBDatabase> {
	if (dbPromise && dbFactory === factory) return dbPromise;
	dbPromise = undefined;
	dbFactory = factory;
	let pending: Promise<IDBDatabase>;
	pending = new Promise<IDBDatabase>((resolve, reject) => {
		let request: IDBOpenDBRequest;
		try {
			request = factory.open(CUSTOM_PACK_DB_NAME, CUSTOM_PACK_DB_VERSION);
		} catch (error) {
			reject(error);
			return;
		}
		request.onupgradeneeded = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains(CUSTOM_PACK_STORE_NAME)) {
				db.createObjectStore(CUSTOM_PACK_STORE_NAME, { keyPath: "id" });
			}
		};
		request.onsuccess = () => {
			const db = request.result;
			db.onversionchange = () => db.close();
			resolve(db);
		};
		request.onerror = () => reject(request.error ?? new Error("Could not open the avatar pack store."));
		request.onblocked = () => reject(new Error("The avatar pack store is blocked."));
	}).catch((error: unknown) => {
		if (dbPromise === pending) {
			dbPromise = undefined;
			dbFactory = undefined;
		}
		throw error;
	});
	dbPromise = pending;
	return pending;
}

async function resolveBackend(): Promise<PackBackend> {
	const factory = idbFactory();
	if (!factory) return { kind: "memory" };
	if (memoryOnlyFactory === factory) return { kind: "memory" };
	try {
		const db = await openPackDb(factory);
		memoryOnlyFactory = undefined;
		return { kind: "indexeddb", db };
	} catch {
		memoryOnlyFactory = factory;
		return { kind: "memory" };
	}
}
function requestResult<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error("Avatar pack store request failed."));
	});
}

function writeTransaction(transaction: IDBTransaction, run: (store: IDBObjectStore) => IDBRequest): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		let settled = false;
		let request: IDBRequest | undefined;
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			reject(error instanceof Error ? error : new Error(String(error ?? "Avatar pack store transaction failed.")));
		};
		transaction.oncomplete = () => {
			if (settled) return;
			settled = true;
			resolve();
		};
		transaction.onerror = () => fail(transaction.error ?? request?.error ?? new Error("Avatar pack store transaction failed."));
		transaction.onabort = () => fail(transaction.error ?? request?.error ?? new Error("Avatar pack store transaction aborted."));
		try {
			request = run(transaction.objectStore(CUSTOM_PACK_STORE_NAME));
			request.onerror = () => fail(request?.error ?? transaction.error ?? new Error("Avatar pack store request failed."));
		} catch (error) {
			fail(error);
		}
	});
}

function cleanPackRecord(raw: unknown): CustomAvatarPack | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.id !== "string" || rec.id.length === 0) return undefined;
	if (typeof rec.name !== "string") return undefined;
	if (typeof rec.prompt !== "string") return undefined;
	if (typeof rec.sheetDataUrl !== "string") return undefined;
	const model = typeof rec.model === "string" ? rec.model : "";
	const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now();
	const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : createdAt;
	const tileSubjects = Array.isArray(rec.tileSubjects)
		? rec.tileSubjects.filter((item): item is string => typeof item === "string").slice(0, 64)
		: undefined;
	return {
		id: rec.id,
		name: rec.name,
		prompt: rec.prompt,
		model,
		createdAt,
		updatedAt,
		sheetDataUrl: rec.sheetDataUrl,
		...(tileSubjects && tileSubjects.length > 0 ? { tileSubjects } : {}),
	};
}

function clonePack(pack: CustomAvatarPack): CustomAvatarPack {
	return { ...pack, ...(pack.tileSubjects ? { tileSubjects: [...pack.tileSubjects] } : {}) };
}

function sortPacks(packs: readonly CustomAvatarPack[]): CustomAvatarPack[] {
	return [...packs].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.name.localeCompare(b.name));
}

async function readAllPacksFromDb(db: IDBDatabase): Promise<CustomAvatarPack[]> {
	const tx = db.transaction(CUSTOM_PACK_STORE_NAME, "readonly");
	const store = tx.objectStore(CUSTOM_PACK_STORE_NAME);
	if (typeof store.getAll === "function") {
		const rows = (await requestResult(store.getAll())) as unknown[];
		return rows.map(cleanPackRecord).filter((pack): pack is CustomAvatarPack => pack !== undefined);
	}
	return await new Promise<CustomAvatarPack[]>((resolve, reject) => {
		const rows: CustomAvatarPack[] = [];
		const request = store.openCursor();
		request.onsuccess = () => {
			const cursor = request.result;
			if (!cursor) {
				resolve(rows);
				return;
			}
			const cleaned = cleanPackRecord(cursor.value);
			if (cleaned) rows.push(cleaned);
			cursor.continue();
		};
		request.onerror = () => reject(request.error ?? new Error("Avatar pack store cursor failed."));
	});
}

async function readPackFromDb(db: IDBDatabase, id: string): Promise<CustomAvatarPack | undefined> {
	const tx = db.transaction(CUSTOM_PACK_STORE_NAME, "readonly");
	const raw = await requestResult(tx.objectStore(CUSTOM_PACK_STORE_NAME).get(id));
	return cleanPackRecord(raw);
}

async function getCustomPackRecord(id: string): Promise<CustomAvatarPack | undefined> {
	const backend = await resolveBackend();
	if (backend.kind === "memory") return memoryPacks.get(id);
	return await readPackFromDb(backend.db, id);
}

export async function getCustomPack(packId: string): Promise<CustomAvatarPack | null> {
	const id = customPackRecordId(packId);
	if (!id) return null;
	const record = await getCustomPackRecord(id);
	return record ? clonePack(record) : null;
}

export async function readCustomPackSheet(packId: string): Promise<string | null> {
	const id = customPackRecordId(packId);
	if (!id) return null;
	const backend = await resolveBackend();
	if (backend.kind === "memory") return memoryPacks.get(id)?.sheetDataUrl ?? null;
	const record = await readPackFromDb(backend.db, id);
	return record?.sheetDataUrl ?? null;
}

export async function listCustomPacks(): Promise<CustomAvatarPack[]> {
	const backend = await resolveBackend();
	if (backend.kind === "memory") return sortPacks([...memoryPacks.values()]).map(clonePack);
	const rows = await readAllPacksFromDb(backend.db);
	return sortPacks(rows).map(clonePack);
}

export async function saveCustomPack(input: SaveCustomPackInput): Promise<CustomAvatarPack> {
	const backend = await resolveBackend();
	const now = Date.now();
	const rawId = typeof input.id === "string" ? input.id.trim() : "";
	const existingId = rawId ? (rawId.startsWith(CUSTOM_PACK_PREFIX) ? rawId.slice(CUSTOM_PACK_PREFIX.length).trim() : rawId) : "";
	const usableExistingId = existingId.length > 0 && !isBuiltInAvatarPackId(existingId) ? existingId : "";
	let existing: CustomAvatarPack | undefined;
	if (usableExistingId) {
		existing = backend.kind === "memory" ? memoryPacks.get(usableExistingId) : await readPackFromDb(backend.db, usableExistingId);
	}
	const id = usableExistingId || `pack_${now.toString(36)}_${randomIdSuffix()}`;
	const createdAt =
		typeof input.createdAt === "number" && Number.isFinite(input.createdAt) ? input.createdAt : (existing?.createdAt ?? now);
	const name = typeof input.name === "string" && input.name.trim().length > 0 ? input.name.trim().slice(0, 120) : "Custom pack";
	const prompt = typeof input.prompt === "string" ? input.prompt : "";
	const model = typeof input.model === "string" ? input.model : "";
	const sheetDataUrl = typeof input.sheetDataUrl === "string" ? input.sheetDataUrl : "";
	const tileSubjects = Array.isArray(input.tileSubjects)
		? input.tileSubjects.filter((item): item is string => typeof item === "string").slice(0, 64)
		: undefined;
	const record: CustomAvatarPack = {
		id,
		name,
		prompt,
		model,
		createdAt,
		updatedAt: now,
		sheetDataUrl,
		...(tileSubjects && tileSubjects.length > 0 ? { tileSubjects } : {}),
	};
	if (backend.kind === "memory") {
		memoryPacks.set(id, record);
	} else {
		const tx = backend.db.transaction(CUSTOM_PACK_STORE_NAME, "readwrite");
		await writeTransaction(tx, (store) => store.put(record));
		// Mirror only after IndexedDB actually committed; a failed transaction rejects above and leaves no ghost row.
		memoryPacks.set(id, record);
	}
	dispatchPackChange(customPackId(id));
	return clonePack(record);
}

export async function deleteCustomPack(packId: string): Promise<void> {
	const id = customPackRecordId(packId);
	if (!id) return;
	const backend = await resolveBackend();
	if (backend.kind === "memory") {
		memoryPacks.delete(id);
	} else {
		const tx = backend.db.transaction(CUSTOM_PACK_STORE_NAME, "readwrite");
		await writeTransaction(tx, (store) => store.delete(id));
		memoryPacks.delete(id);
	}
	const active = readActiveAvatarPackId();
	if (active === customPackId(id)) {
		setActiveAvatarPackId(DEFAULT_AVATAR_PACK_ID);
	} else {
		dispatchPackChange(active);
	}
}

function randomIdSuffix(): string {
	try {
		if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
			const bytes = crypto.getRandomValues(new Uint8Array(4));
			return Array.from(bytes)
				.map((byte) => byte.toString(36).padStart(2, "0"))
				.join("")
				.slice(0, 8);
		}
	} catch {
		// Fall through to Math.random.
	}
	return Math.random().toString(36).slice(2, 10);
}
