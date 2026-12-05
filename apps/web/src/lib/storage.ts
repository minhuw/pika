import { normalizeBase } from "./base";

/**
 * Resolves the browser storage scope from `<meta name="pika-storage-base">` if present and non-empty,
 * else `<meta name="pika-base">`, normalized identically to `normalizeBase` (`""` or `"/"` -> `"/"`).
 */
export function readStorageBase(doc: Document | undefined = typeof document !== "undefined" ? document : undefined): string {
	if (!doc) return "/";
	const storageMeta = doc.querySelector('meta[name="pika-storage-base"]')?.getAttribute("content");
	if (storageMeta && storageMeta.trim() !== "") return normalizeBase(storageMeta);
	const baseMeta = doc.querySelector('meta[name="pika-base"]')?.getAttribute("content");
	return normalizeBase(baseMeta);
}

/** Storage prefix: empty at `"/"`, else `${base}:`. */
export function storagePrefix(base: string = readStorageBase()): string {
	const normalized = normalizeBase(base);
	return normalized === "/" ? "" : `${normalized}:`;
}

/** Keys `"/"` unprefixed for backwards compatibility; non-`"/"` bases become `${base}:${key}`. */
export function storageKey(key: string, base: string = readStorageBase()): string {
	return `${storagePrefix(base)}${key}`;
}

/** IndexedDB database name for node keys & pins: `"pika-nodes"` at `"/"`, else `"pika-nodes:${base}"`. */
export function indexedDbName(base: string = readStorageBase()): string {
	const normalized = normalizeBase(base);
	return normalized === "/" ? "pika-nodes" : `pika-nodes:${normalized}`;
}

/** Reads a base-scoped `localStorage` entry, returning `null` if unavailable or unset. */
export function readLocal(key: string): string | null {
	try {
		return localStorage.getItem(storageKey(key));
	} catch {
		return null;
	}
}

/** Writes a base-scoped `localStorage` entry, ignoring quota/private-mode errors. */
export function writeLocal(key: string, value: string): void {
	try {
		localStorage.setItem(storageKey(key), value);
	} catch {
		// Private browsing or quota full; continue with in-memory state.
	}
}

/** Removes a base-scoped `localStorage` entry, ignoring storage errors. */
export function removeLocal(key: string): void {
	try {
		localStorage.removeItem(storageKey(key));
	} catch {
		// Ignore private browsing/storage errors.
	}
}
