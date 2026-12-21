/**
 * Single source of truth for the curated core Shiki languages bundled for `@pierre/diffs`.
 * Imported by both `apps/web/vite.config.ts` (to prune ~450 unused Shiki grammar chunks from
 * `dist/assets/`) and `apps/web/src/components/PierreDiffSurface.tsx` (to downgrade unsupported
 * extensions cleanly to `"text"` without throwing in `resolveLanguage`).
 */

export const CORE_SHIKI_LANG_IDS = [
	"typescript",
	"javascript",
	"jsx",
	"tsx",
	"rust",
	"python",
	"go",
	"json",
	"jsonc",
	"jsonl",
	"yaml",
	"toml",
	"css",
	"scss",
	"html",
	"markdown",
	"shellscript",
	"sql",
	"diff",
	"c",
	"cpp",
	"java",
	"swift",
	"ruby",
	"php",
	"docker",
	"astro",
	"vue",
	"svelte",
	"graphql",
	"xml",
	"ini",
] as const;

export type CoreShikiLangId = (typeof CORE_SHIKI_LANG_IDS)[number];

/** Shiki language aliases mapped onto their canonical grammar IDs in `CORE_SHIKI_LANG_IDS`. */
export const CORE_SHIKI_LANG_ALIASES: Readonly<Record<string, CoreShikiLangId>> = {
	ts: "typescript",
	mts: "typescript",
	cts: "typescript",
	js: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	rs: "rust",
	py: "python",
	yml: "yaml",
	md: "markdown",
	bash: "shellscript",
	sh: "shellscript",
	shell: "shellscript",
	zsh: "shellscript",
	"c++": "cpp",
	rb: "ruby",
	dockerfile: "docker",
	gql: "graphql",
	properties: "ini",
};

const CORE_LANG_SET: ReadonlySet<string> = new Set<string>([
	...CORE_SHIKI_LANG_IDS,
	...Object.keys(CORE_SHIKI_LANG_ALIASES),
]);

export function isBundledShikiLanguage(lang: string | undefined): boolean {
	if (!lang || lang === "text" || lang === "ansi") return true;
	return CORE_LANG_SET.has(lang);
}
