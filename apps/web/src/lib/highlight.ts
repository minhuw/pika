// highlight.js core and a few grammars, loaded on first use in a separate chunk.

export interface HighlightOptions {
	/** Whether to read/write `highlightCache`. Pass `false` while streaming so transient prefixes never pollute the LRU. */
	cache?: boolean;
}

type Highlighter = (code: string, language: string, options?: HighlightOptions) => string | null;

export const HIGHLIGHT_CACHE_LIMIT = 256;
/** Hard UTF-16 byte cap across all cached highlight entries (8 MiB). */
export const HIGHLIGHT_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** Skip caching individual blocks whose input or highlighted HTML exceeds 128 KiB. */
export const HIGHLIGHT_CACHE_MAX_ENTRY_BYTES = 128 * 1024;

/**
 * Synchronous byte-budgeted LRU cache (capped at `HIGHLIGHT_CACHE_LIMIT` entries and
 * `HIGHLIGHT_CACHE_MAX_BYTES` total bytes) to prevent raw-text flashes without unbounded heap retention.
 */
export const highlightCache = new Map<string, string>();
const highlightCacheBytes = new Map<string, number>();
let totalHighlightCacheBytes = 0;

let loader: Promise<Highlighter> | null = null;
let loadedHighlighter: ((code: string, language: string) => string | null) | null = null;

/** Compact 64-bit dual-FNV1a fingerprint so large code snippets are not retained twice as Map keys. */
function hashCodeCompact(code: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < code.length; i++) {
		const ch = code.charCodeAt(i);
		h1 ^= ch;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= ch + (i & 0xff);
		h2 = Math.imul(h2, 0x85ebca6b);
	}
	return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

function cacheKey(lang: string, code: string): string {
	if (code.length <= 128) return `${lang}\0${code}`;
	return `${lang}\0${code.length}\0${hashCodeCompact(code)}\0${code.slice(0, 24)}\0${code.slice(-24)}`;
}

function syncExternalClear(): void {
	if (highlightCache.size === 0 && totalHighlightCacheBytes !== 0) {
		highlightCacheBytes.clear();
		totalHighlightCacheBytes = 0;
	}
}

function estimateEntryBytes(key: string, html: string): number {
	return (key.length + html.length) * 2;
}

function setCachedHighlight(lang: string, code: string, html: string): void {
	syncExternalClear();
	// Never retain huge blocks (>128 KiB raw or highlighted) in the long-lived LRU.
	const codeBytes = code.length * 2;
	if (codeBytes > HIGHLIGHT_CACHE_MAX_ENTRY_BYTES) return;
	const key = cacheKey(lang, code);
	const entryBytes = estimateEntryBytes(key, html);
	if (entryBytes > HIGHLIGHT_CACHE_MAX_ENTRY_BYTES) return;

	const prevBytes = highlightCacheBytes.get(key);
	if (prevBytes !== undefined) {
		totalHighlightCacheBytes -= prevBytes;
		highlightCache.delete(key);
		highlightCacheBytes.delete(key);
	}

	highlightCache.set(key, html);
	highlightCacheBytes.set(key, entryBytes);
	totalHighlightCacheBytes += entryBytes;

	while (highlightCache.size > HIGHLIGHT_CACHE_LIMIT || totalHighlightCacheBytes > HIGHLIGHT_CACHE_MAX_BYTES) {
		const oldest = highlightCache.keys().next().value;
		if (oldest === undefined) break;
		highlightCache.delete(oldest);
		const removedBytes = highlightCacheBytes.get(oldest) ?? 0;
		highlightCacheBytes.delete(oldest);
		totalHighlightCacheBytes = Math.max(0, totalHighlightCacheBytes - removedBytes);
	}
}

/** Current tracked byte footprint of `highlightCache`. */
export function getHighlightCacheBytes(): number {
	syncExternalClear();
	return totalHighlightCacheBytes;
}

/** Synchronous O(1) LRU lookup for previously highlighted HTML; returns `null` on miss. */
export function getCachedHighlight(code: string, language: string | undefined): string | null {
	syncExternalClear();
	const lang = normalizeLanguage(language);
	if (!lang) return null;
	if (code.length * 2 > HIGHLIGHT_CACHE_MAX_ENTRY_BYTES) return null;
	const key = cacheKey(lang, code);
	const hit = highlightCache.get(key);
	if (hit === undefined) return null;
	// Refresh recency in O(1) via Map insertion order.
	highlightCache.delete(key);
	highlightCache.set(key, hit);
	return hit;
}

/**
 * Synchronously returns cached highlighted HTML, or highlights synchronously when the grammar chunk
 * is already loaded (caching into `highlightCache` unless `options.cache === false`). Returns `null`
 * if the chunk is not loaded yet or the language is unsupported.
 */
export function highlightCodeSync(code: string, language: string | undefined, options?: HighlightOptions): string | null {
	const lang = normalizeLanguage(language);
	if (!lang) return null;
	const useCache = options?.cache !== false;
	if (useCache) {
		const cached = getCachedHighlight(code, lang);
		if (cached !== null) return cached;
	}
	if (!loadedHighlighter) return null;
	const value = loadedHighlighter(code, lang);
	if (value !== null && useCache) {
		setCachedHighlight(lang, code, value);
	}
	return value;
}

export function isHighlighterLoaded(): boolean {
	return loadedHighlighter !== null;
}

export function clearHighlightCache(): void {
	highlightCache.clear();
	highlightCacheBytes.clear();
	totalHighlightCacheBytes = 0;
}

export function loadHighlighter(): Promise<Highlighter> {
	if (!loader) {
		const pending: Promise<Highlighter> = import("./highlight-languages")
			.then(({ default: hljs }) => {
				const rawHighlight = (code: string, language: string): string | null => {
					const lang = normalizeLanguage(language);
					if (!lang || !hljs.getLanguage(lang)) return null;
					return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
				};
				loadedHighlighter = rawHighlight;
				const cachedHighlight: Highlighter = (code: string, language: string, options?: HighlightOptions) => {
					const lang = normalizeLanguage(language);
					if (!lang) return null;
					const useCache = options?.cache !== false;
					if (useCache) {
						const cached = getCachedHighlight(code, lang);
						if (cached !== null) return cached;
					}
					const value = rawHighlight(code, lang);
					if (value !== null && useCache) {
						setCachedHighlight(lang, code, value);
					}
					return value;
				};
				return cachedHighlight;
			})
			.catch((error) => {
				if (loader === pending) loader = null;
				throw error;
			});
		loader = pending;
	}
	return loader;
}

const EXTENSIONS: Record<string, string> = {
	ts: "typescript",
	tsx: "typescript",
	mts: "typescript",
	cts: "typescript",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	json: "json",
	jsonl: "json",
	py: "python",
	rs: "rust",
	go: "go",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	fish: "bash",
	css: "css",
	html: "xml",
	xml: "xml",
	svg: "xml",
	md: "markdown",
	markdown: "markdown",
	yml: "yaml",
	yaml: "yaml",
	toml: "ini",
	ini: "ini",
	sql: "sql",
	diff: "diff",
	patch: "diff",
	c: "c",
	h: "c",
	cc: "cpp",
	cpp: "cpp",
	hpp: "cpp",
	java: "java",
	rb: "ruby",
	dockerfile: "dockerfile",
};

const ALIASES: Record<string, string> = {
	js: "javascript",
	ts: "typescript",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	console: "bash",
	py: "python",
	rs: "rust",
	yml: "yaml",
	html: "xml",
	toml: "ini",
	jsonc: "json",
	md: "markdown",
};

export function languageForPath(path: string | undefined): string | undefined {
	if (!path) return undefined;
	const name = path.split(/[\\/]/).pop()?.toLowerCase() ?? "";
	if (name === "dockerfile") return "dockerfile";
	const ext = name.includes(".") ? name.split(".").pop() : undefined;
	return ext ? EXTENSIONS[ext] : undefined;
}

export function normalizeLanguage(language: string | undefined): string | undefined {
	if (!language) return undefined;
	const lower = language.toLowerCase();
	return ALIASES[lower] ?? lower;
}
