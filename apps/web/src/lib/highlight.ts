// highlight.js core and a few grammars, loaded on first use in a separate chunk.

type Highlighter = (code: string, language: string) => string | null;

export const HIGHLIGHT_CACHE_LIMIT = 256;

/** Synchronous 256-entry LRU cache keyed by `${normalizedLang}\0${code}` to prevent raw-text flashes. */
export const highlightCache = new Map<string, string>();

let loader: Promise<Highlighter> | null = null;
let loadedHighlighter: Highlighter | null = null;

function cacheKey(lang: string, code: string): string {
	return `${lang}\0${code}`;
}

function setCachedHighlight(lang: string, code: string, html: string): void {
	const key = cacheKey(lang, code);
	if (highlightCache.has(key)) {
		highlightCache.delete(key);
	}
	highlightCache.set(key, html);
	while (highlightCache.size > HIGHLIGHT_CACHE_LIMIT) {
		const oldest = highlightCache.keys().next().value;
		if (oldest === undefined) break;
		highlightCache.delete(oldest);
	}
}

/** Synchronous O(1) LRU lookup for previously highlighted HTML; returns `null` on miss. */
export function getCachedHighlight(code: string, language: string | undefined): string | null {
	const lang = normalizeLanguage(language);
	if (!lang) return null;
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
 * is already loaded (caching into `highlightCache`). Returns `null` if the chunk is not loaded yet
 * or the language is unsupported.
 */
export function highlightCodeSync(code: string, language: string | undefined): string | null {
	const lang = normalizeLanguage(language);
	if (!lang) return null;
	const cached = getCachedHighlight(code, lang);
	if (cached !== null) return cached;
	if (!loadedHighlighter) return null;
	const value = loadedHighlighter(code, lang);
	if (value !== null) {
		setCachedHighlight(lang, code, value);
	}
	return value;
}

export function isHighlighterLoaded(): boolean {
	return loadedHighlighter !== null;
}

export function clearHighlightCache(): void {
	highlightCache.clear();
}

export function loadHighlighter(): Promise<Highlighter> {
	if (!loader) {
		const pending: Promise<Highlighter> = import("./highlight-languages")
			.then(({ default: hljs }) => {
				const rawHighlight: Highlighter = (code: string, language: string) => {
					const lang = normalizeLanguage(language);
					if (!lang || !hljs.getLanguage(lang)) return null;
					return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
				};
				loadedHighlighter = rawHighlight;
				const cachedHighlight: Highlighter = (code: string, language: string) => {
					const lang = normalizeLanguage(language);
					if (!lang) return null;
					const cached = getCachedHighlight(code, lang);
					if (cached !== null) return cached;
					const value = rawHighlight(code, lang);
					if (value !== null) {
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
