import { QueryClient, QueryClientContext, type UseQueryResult, useQuery } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { paneCwd } from "./client/normalize";
import type { TerminalInfo } from "./contract";
import { expandHome, type NodeFiles, within } from "./files";
import { rootFor } from "./tree";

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
	#staleListeners = new WeakMap<NodeFiles, Set<(root?: string) => void>>();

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
	 * Resolves a fresh file listing for `(files, root)`, awaiting network revalidation when missing or stale.
	 * Preserves warm stale paths if revalidation fails or is within error backoff, and never poisons the cache.
	 */
	revalidate(files: NodeFiles, root: string, options: { home?: string } = {}): Promise<FileListResult> {
		const normRoot = normalizeFileListRoot(root, options.home);
		const map = this.#rootsMap(files);
		const record = this.#touchRecord(map, normRoot);
		const now = this.#now();

		if (record.paths !== undefined && !record.markedStale && now - record.fetchedAt < this.#freshTtlMs) {
			return Promise.resolve({
				root: normRoot,
				paths: record.paths,
				truncated: record.truncated,
				stale: false,
			});
		}

		const fallbackStale = (): FileListResult | undefined => {
			if (record.paths !== undefined && this.#now() - record.fetchedAt <= this.#staleTtlMs) {
				return {
					root: normRoot,
					paths: record.paths,
					truncated: record.truncated,
					stale: true,
				};
			}
			return undefined;
		};

		if (record.inFlight) {
			return record.inFlight.catch((error: unknown) => {
				const stale = fallbackStale();
				if (stale) return stale;
				throw error;
			});
		}

		if (record.lastErrorAt > 0 && now - record.lastErrorAt < this.#errorBackoffMs) {
			const stale = fallbackStale();
			if (stale) return Promise.resolve(stale);
			return Promise.reject(record.lastError ?? new Error("File list temporarily unavailable"));
		}

		return this.#fetch(files, normRoot, record).catch((error: unknown) => {
			const stale = fallbackStale();
			if (stale) return stale;
			throw error;
		});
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

	/** Subscribes to FS-mutation staleness notifications (e.g. from agent tool completions) for `files`. */
	onStale(files: NodeFiles, listener: (root?: string) => void): () => void {
		let set = this.#staleListeners.get(files);
		if (!set) {
			set = new Set();
			this.#staleListeners.set(files, set);
		}
		set.add(listener);
		return () => {
			const current = this.#staleListeners.get(files);
			current?.delete(listener);
			if (current?.size === 0) this.#staleListeners.delete(files);
		};
	}

	/**
	 * Marks matching cached root(s) stale while preserving existing paths for instant SWR return.
	 * If `root` is omitted, marks all cached roots for `files` stale.
	 */
	markStale(files: NodeFiles, root?: string, options?: { home?: string }): void {
		const normRoot = root ? normalizeFileListRoot(root, options?.home) : undefined;
		const listeners = this.#staleListeners.get(files);
		if (listeners && listeners.size > 0) {
			for (const listener of [...listeners]) listener(normRoot || undefined);
		}
		const map = this.#byFiles.get(files);
		if (!map || map.size === 0) return;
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
			this.#staleListeners.delete(files);
		} else {
			this.#byFiles = new WeakMap();
			this.#staleListeners = new WeakMap();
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

let nextQueryObjectToken = 0;
const queryObjectTokens = new WeakMap<object, number>();

function queryObjectToken(target: object | undefined): number {
	if (!target) return 0;
	let token = queryObjectTokens.get(target);
	if (token === undefined) {
		token = ++nextQueryObjectToken;
		queryObjectTokens.set(target, token);
	}
	return token;
}

export interface UseNodeFileListQueryOptions {
	readonly files?: NodeFiles;
	readonly root?: string;
	readonly roots?: readonly string[];
	readonly terminal?: TerminalInfo;
	readonly home: string;
	readonly cache?: FileListCache;
}

/**
 * TanStack Query hook over `FileListCache`: serves 0ms warm peeks via `initialData`,
 * revalidates stale or invalidated entries in the background, and falls back safely
 * when rendered outside a `<QueryClientProvider>` (e.g. isolated unit tests).
 */
export function useNodeFileListQuery({
	files,
	root,
	roots = [],
	terminal,
	home,
	cache = sharedFileListCache,
}: UseNodeFileListQueryOptions): UseQueryResult<FileListResult, unknown> {
	const contextClient = useContext(QueryClientContext);
	const [fallbackClient] = useState(() =>
		contextClient
			? undefined
			: new QueryClient({
					defaultOptions: {
						queries: {
							retry: false,
							refetchOnWindowFocus: false,
						},
					},
				}),
	);
	const queryClient = contextClient ?? fallbackClient!;

	const knownRoot = files
		? root
			? normalizeFileListRoot(root, home)
			: !terminal
				? normalizeFileListRoot(
						rootFor(
							roots.map((path) => ({ path })),
							undefined,
							home,
						),
						home,
					)
				: undefined
		: undefined;

	const cacheToken = queryObjectToken(cache);
	const filesToken = queryObjectToken(files);
	const rootsKey = roots.join("\0");
	const queryKey = knownRoot
		? (["node-file-list", cacheToken, filesToken, knownRoot] as const)
		: (["node-file-list", cacheToken, filesToken, "terminal", terminal?.terminalId ?? "", home, rootsKey] as const);

	return useQuery<FileListResult, unknown>(
		{
			queryKey,
			enabled: Boolean(files),
			staleTime: FILE_LIST_FRESH_TTL_MS,
			gcTime: contextClient ? FILE_LIST_STALE_TTL_MS : Number.POSITIVE_INFINITY,
			retry: false,
			refetchOnWindowFocus: false,
			refetchOnMount: (query) => {
				if (!files || !knownRoot) return "always";
				const snap = cache.peek(files, knownRoot, { home });
				if (!snap || snap.stale || snap.paths !== query.state.data?.paths) {
					return "always";
				}
				return true;
			},
			initialData: () => {
				if (!files || !knownRoot) return undefined;
				const snap = cache.peek(files, knownRoot, { home });
				if (!snap) return undefined;
				return {
					root: snap.root,
					paths: snap.paths,
					truncated: snap.truncated,
					stale: snap.stale,
				};
			},
			initialDataUpdatedAt: () => {
				if (!files || !knownRoot) return undefined;
				const snap = cache.peek(files, knownRoot, { home });
				if (!snap) return undefined;
				return snap.stale ? 0 : snap.fetchedAt;
			},
			queryFn: async ({ signal }) => {
				if (!files) throw new Error("NodeFiles unavailable");
				if (knownRoot) {
					return cache.revalidate(files, knownRoot, { home });
				}
				const cwd = terminal ? await paneCwd((type, params) => files.request(type, params), terminal) : undefined;
				const resolvedRoot = normalizeFileListRoot(
					rootFor(
						roots.map((path) => ({ path })),
						cwd,
						home,
					),
					home,
				);
				const warm = cache.peek(files, resolvedRoot, { home });
				if (warm?.stale && !signal.aborted) {
					queryClient.setQueryData<FileListResult>(queryKey, {
						root: warm.root,
						paths: warm.paths,
						truncated: warm.truncated,
						stale: true,
					});
				}
				return cache.revalidate(files, resolvedRoot, { home });
			},
		},
		queryClient,
	);
}
