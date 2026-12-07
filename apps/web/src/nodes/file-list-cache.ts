import { expandHome, within, type NodeFiles } from "./files";

export const FILE_LIST_FRESH_TTL_MS = 30_000;
export const FILE_LIST_STALE_TTL_MS = 300_000;
export const FILE_LIST_ERROR_BACKOFF_MS = 5_000;
export const FILE_LIST_MAX_ROOTS = 16;

export interface FileListResult {
	readonly root: string;
	readonly paths: readonly string[];
	readonly truncated: boolean;
	/** True when returned immediately from stale cache while a deduplicated background revalidation runs. */
	readonly stale: boolean;
}

export interface FileListEntrySnapshot {
	readonly root: string;
	readonly paths: readonly string[];
	readonly truncated: boolean;
	readonly fetchedAt: number;
	readonly stale: boolean;
}

export interface FileListCacheOptions {
	readonly freshTtlMs?: number;
	readonly staleTtlMs?: number;
	readonly errorBackoffMs?: number;
	readonly maxRoots?: number;
	readonly now?: () => number;
}

export interface FileListGetOptions {
	readonly home?: string;
	readonly forceRefresh?: boolean;
	/** Invoked if a stale-while-revalidate background refresh completes with updated results. */
	readonly onUpdate?: (result: FileListResult) => void;
}

interface CacheRecord {
	paths?: readonly string[];
	truncated: boolean;
	fetchedAt: number;
	markedStale: boolean;
	lastErrorAt: number;
	lastError?: unknown;
	inFlight?: Promise<FileListResult>;
	generation: number;
	listeners: Set<(result: FileListResult) => void>;
}

function defaultNow(): number {
	return Date.now();
}

/** Normalizes a root path using optional `home` expansion (`~`, `~/...`) and strips redundant trailing slashes. */
export function normalizeFileListRoot(root: string, home?: string): string {
	const trimmed = root.trim();
	if (!trimmed) return trimmed;
	const expanded = home ? (expandHome(trimmed, home) ?? trimmed) : trimmed;
	if (expanded === "/") return "/";
	return expanded.replace(/\/+$/, "") || "/";
}

/**
 * Non-sticky stale-while-revalidate (SWR) `fs.list` cache scoped per `NodeFiles` channel instance.
 *
 * - Fresh hits (`< 30s`, not invalidated) return at 0ms with 0 RPCs.
 * - Stale hits (`<= 300s`, or invalidated via `markStale` / `markAllStale`) return cached paths at 0ms
 *   and trigger a single deduplicated background refresh.
 * - Errors NEVER poison the cache with `[]`: prior good paths stay intact, cold errors apply a 5s
 *   backoff to avoid retry storms, and subsequent calls after backoff retry cleanly.
 * - Bounded LRU (`MAX_ROOTS = 16`) per `NodeFiles` instance; automatically GC'd when a channel closes.
 */
export class FileListCache {
	readonly #freshTtlMs: number;
	readonly #staleTtlMs: number;
	readonly #errorBackoffMs: number;
	readonly #maxRoots: number;
	readonly #now: () => number;
	#byFiles = new WeakMap<NodeFiles, Map<string, CacheRecord>>();

	constructor(options: FileListCacheOptions = {}) {
		this.#freshTtlMs = Math.max(0, options.freshTtlMs ?? FILE_LIST_FRESH_TTL_MS);
		this.#staleTtlMs = Math.max(this.#freshTtlMs, options.staleTtlMs ?? FILE_LIST_STALE_TTL_MS);
		this.#errorBackoffMs = Math.max(0, options.errorBackoffMs ?? FILE_LIST_ERROR_BACKOFF_MS);
		this.#maxRoots = Math.max(1, options.maxRoots ?? FILE_LIST_MAX_ROOTS);
		this.#now = options.now ?? defaultNow;
	}

	/** Synchronous 0ms cache lookup for instant UI initialization (`QuickOpen`, `@file` autocomplete). */
	peek(files: NodeFiles, root: string, options?: { home?: string }): FileListEntrySnapshot | undefined {
		const normRoot = normalizeFileListRoot(root, options?.home);
		if (!normRoot) return undefined;
		const map = this.#byFiles.get(files);
		const record = map?.get(normRoot);
		if (!record || record.paths === undefined) return undefined;
		const age = this.#now() - record.fetchedAt;
		if (age > this.#staleTtlMs) return undefined;
		const stale = record.markedStale || age >= this.#freshTtlMs;
		return {
			root: normRoot,
			paths: record.paths,
			truncated: record.truncated,
			fetchedAt: record.fetchedAt,
			stale,
		};
	}

	/**
	 * Fetches (or serves from SWR cache) the file listing for `(files, root)`.
	 * Never caches `[]` on error and deduplicates concurrent requests per root.
	 */
	get(files: NodeFiles, root: string, options: FileListGetOptions = {}): Promise<FileListResult> {
		const normRoot = normalizeFileListRoot(root, options.home);
		const map = this.#rootsMap(files);
		const record = this.#touchRecord(map, normRoot);
		const now = this.#now();

		if (!options.forceRefresh && record.paths !== undefined) {
			const age = now - record.fetchedAt;
			if (!record.markedStale && age < this.#freshTtlMs) {
				return Promise.resolve({
					root: normRoot,
					paths: record.paths,
					truncated: record.truncated,
					stale: false,
				});
			}
			if (age <= this.#staleTtlMs) {
				const staleResult: FileListResult = {
					root: normRoot,
					paths: record.paths,
					truncated: record.truncated,
					stale: true,
				};
				const inErrorBackoff = record.lastErrorAt > 0 && now - record.lastErrorAt < this.#errorBackoffMs;
				if (!inErrorBackoff) {
					const bg = this.#fetch(files, normRoot, record);
					if (options.onUpdate) {
						const cb = options.onUpdate;
						void bg.then(cb, () => {});
					} else {
						void bg.catch(() => {});
					}
				}
				return Promise.resolve(staleResult);
			}
		}

		if (record.inFlight) {
			return record.inFlight;
		}

		if (!options.forceRefresh && record.lastErrorAt > 0 && now - record.lastErrorAt < this.#errorBackoffMs) {
			return Promise.reject(record.lastError ?? new Error("File list temporarily unavailable"));
		}

		return this.#fetch(files, normRoot, record);
	}

	/**
	 * Convenience helper for `@file` mention autocomplete: returns cached/fresh paths as `string[]`
	 * and degrades errors to `[]` at the caller boundary without poisoning the underlying cache.
	 */
	async getPaths(
		files: NodeFiles,
		root: string,
		options?: { home?: string; onUpdate?: (paths: readonly string[]) => void },
	): Promise<string[]> {
		try {
			const res = await this.get(files, root, {
				...(options?.home ? { home: options.home } : {}),
				...(options?.onUpdate ? { onUpdate: (fresh) => options.onUpdate?.(fresh.paths) } : {}),
			});
			return [...res.paths];
		} catch {
			return [];
		}
	}

	/** Fire-and-forget cache warm-up (e.g. on cwd selection); never throws unhandled rejections. */
	prefetch(files: NodeFiles, root: string, options?: { home?: string }): void {
		const normRoot = normalizeFileListRoot(root, options?.home);
		if (!normRoot) return;
		void this.get(files, normRoot).catch(() => {});
	}

	/** Subscribes to background SWR updates for `(files, root)`. */
	subscribe(files: NodeFiles, root: string, listener: (result: FileListResult) => void, options?: { home?: string }): () => void {
		const normRoot = normalizeFileListRoot(root, options?.home);
		const map = this.#rootsMap(files);
		const record = this.#touchRecord(map, normRoot);
		record.listeners.add(listener);
		return () => {
			record.listeners.delete(listener);
		};
	}

	/**
	 * Marks matching cached root(s) stale while preserving existing paths for instant SWR return.
	 * If `root` is omitted, marks all cached roots for `files` stale.
	 */
	markStale(files: NodeFiles, root?: string, options?: { home?: string }): void {
		const map = this.#byFiles.get(files);
		if (!map || map.size === 0) return;
		if (!root) {
			this.markAllStale(files);
			return;
		}
		const normRoot = normalizeFileListRoot(root, options?.home);
		if (!normRoot) {
			this.markAllStale(files);
			return;
		}
		for (const [cachedRoot, record] of map) {
			if (within(normRoot, cachedRoot) || within(cachedRoot, normRoot)) {
				record.markedStale = true;
				record.generation++;
			}
		}
	}

	/** Marks all cached roots for `files` stale (retaining cached paths for instant SWR reads). */
	markAllStale(files: NodeFiles): void {
		const map = this.#byFiles.get(files);
		if (!map) return;
		for (const record of map.values()) {
			record.markedStale = true;
			record.generation++;
		}
	}

	/** Clears cached entries for a specific `NodeFiles` instance (or resets all instances). */
	clear(files?: NodeFiles): void {
		if (files) {
			this.#byFiles.delete(files);
		} else {
			this.#byFiles = new WeakMap();
		}
	}

	/** Returns the number of cached roots currently tracked for `files` (for diagnostics/tests). */
	size(files: NodeFiles): number {
		return this.#byFiles.get(files)?.size ?? 0;
	}

	#rootsMap(files: NodeFiles): Map<string, CacheRecord> {
		let map = this.#byFiles.get(files);
		if (!map) {
			map = new Map();
			this.#byFiles.set(files, map);
		}
		return map;
	}

	#touchRecord(map: Map<string, CacheRecord>, normRoot: string): CacheRecord {
		let record = map.get(normRoot);
		if (record) {
			map.delete(normRoot);
			map.set(normRoot, record);
			return record;
		}
		record = {
			truncated: false,
			fetchedAt: 0,
			markedStale: false,
			lastErrorAt: 0,
			generation: 0,
			listeners: new Set(),
		};
		map.set(normRoot, record);
		while (map.size > this.#maxRoots) {
			const oldest = map.keys().next().value;
			if (oldest === undefined || oldest === normRoot) break;
			map.delete(oldest);
		}
		return record;
	}

	#fetch(files: NodeFiles, normRoot: string, record: CacheRecord): Promise<FileListResult> {
		if (record.inFlight) return record.inFlight;
		const startedGen = record.generation;
		const pending = files
			.request("fs.list", { root: normRoot })
			.then((listed) => {
				const paths = Object.freeze(Array.isArray(listed.paths) ? [...listed.paths] : []);
				const truncated = Boolean(listed.truncated);
				record.paths = paths;
				record.truncated = truncated;
				record.fetchedAt = this.#now();
				record.lastErrorAt = 0;
				record.lastError = undefined;
				if (record.generation === startedGen) {
					record.markedStale = false;
				}
				const fresh: FileListResult = {
					root: normRoot,
					paths,
					truncated,
					stale: false,
				};
				for (const listener of [...record.listeners]) {
					listener(fresh);
				}
				return fresh;
			})
			.catch((error: unknown) => {
				// Never overwrite previously cached paths with `[]`; record backoff timestamp only.
				record.lastErrorAt = this.#now();
				record.lastError = error;
				throw error;
			})
			.finally(() => {
				if (record.inFlight === pending) {
					record.inFlight = undefined;
				}
			});
		record.inFlight = pending;
		return pending;
	}
}

/** Shared SWR `fs.list` cache used across `QuickOpen`, `@file` autocomplete, `DraftThreadView`, and `NodesClient`. */
export const sharedFileListCache = new FileListCache();

/** Shared replacement for `loadFilePathsCached` using the non-sticky SWR `sharedFileListCache`. */
export function loadFilePathsSWR(
	files: NodeFiles,
	root: string,
	options?: { home?: string; onUpdate?: (paths: readonly string[]) => void },
): Promise<string[]> {
	return sharedFileListCache.getPaths(files, root, options);
}
