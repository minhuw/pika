/// <reference types="vitest/config" />
import { dirname } from "node:path";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { devPreview } from "./dev/plugin.ts";
import { docsContent } from "./docs/plugin.ts";
import { CORE_SHIKI_LANG_ALIASES, CORE_SHIKI_LANG_IDS } from "./src/lib/shiki-langs.ts";

const VIRTUAL_SHIKI_LANGS = "\0virtual:pika-shiki-langs";
const VIRTUAL_SHIKI_THEMES = "\0virtual:pika-shiki-themes";
const VIRTUAL_PIERRE_THEMES = "\0virtual:pika-pierre-theming-themes";
const VIRTUAL_HIGHLIGHTS_STUB = "\0virtual:pika-stub-highlights";
const VIRTUAL_HIGHLIGHTS_THEMES_STUB = "\0virtual:pika-stub-highlights-themes";
const VIRTUAL_SHIKI_WASM_STUB = "\0virtual:pika-stub-shiki-wasm";
const VIRTUAL_SHIKI_ONIG_STUB = "\0virtual:pika-stub-shiki-oniguruma";

/**
 * Prunes ~450 unused Shiki language grammars, ~60 unused Shiki/Pierre theme packs, the unused
 * `@pierre/highlights` backend, and the unused Oniguruma WASM engine (Pika strictly runs
 * `@pierre/diffs` with `preferredHighlighter: "shiki-js"` and `pierre-dark`/`pierre-light`).
 */
function shikiDietPlugin(options: { worker?: boolean } = {}): Plugin {
	const isWorker = Boolean(options.worker);
	let shikiLangsEntry: string | undefined;
	let pierreThemesEntry: string | undefined;

	return {
		name: isWorker ? "pika-shiki-diet-worker" : "pika-shiki-diet",
		enforce: "pre",
		async resolveId(id, importer) {
			if (id === "shiki/langs") {
				if (!isWorker && !shikiLangsEntry) {
					const resolved = await this.resolve(id, importer, { skipSelf: true });
					shikiLangsEntry = resolved?.id;
				}
				return VIRTUAL_SHIKI_LANGS;
			}
			if (id === "shiki/themes") return VIRTUAL_SHIKI_THEMES;
			if (id === "@pierre/theming/themes") {
				if (!isWorker && !pierreThemesEntry) {
					const resolved = await this.resolve(id, importer, { skipSelf: true });
					pierreThemesEntry = resolved?.id;
				}
				return VIRTUAL_PIERRE_THEMES;
			}
			if (id === "@pierre/highlights") return VIRTUAL_HIGHLIGHTS_STUB;
			if (id === "@pierre/highlights/themes/loader") return VIRTUAL_HIGHLIGHTS_THEMES_STUB;
			if (id === "shiki/wasm") return VIRTUAL_SHIKI_WASM_STUB;
			if (id === "shiki/engine/oniguruma") return VIRTUAL_SHIKI_ONIG_STUB;
			return undefined;
		},
		async load(id) {
			if (id === VIRTUAL_SHIKI_LANGS) {
				// Inside `@pierre/diffs`'s worker bundle, languages are always pre-resolved on the main thread
				// and sent via `resolvedLanguages`; the worker's `import("shiki/langs")` branch is dead code.
				if (isWorker) {
					return [
						"export const bundledLanguagesBase = {};",
						"export const bundledLanguagesAlias = {};",
						"export const bundledLanguages = {};",
						"export const bundledLanguagesInfo = [];",
					].join("\n");
				}
				const baseEntries: string[] = [];
				const infoEntries: string[] = [];
				for (const lang of CORE_SHIKI_LANG_IDS) {
					const resolved = await this.resolve(`@shikijs/langs/${lang}`, shikiLangsEntry);
					const target = resolved?.id ?? `@shikijs/langs/${lang}`;
					const spec = JSON.stringify(target);
					baseEntries.push(`\t${JSON.stringify(lang)}: () => import(${spec}),`);
					infoEntries.push(`\t{ id: ${JSON.stringify(lang)}, name: ${JSON.stringify(lang)}, import: () => import(${spec}) },`);
				}
				const aliasEntries = Object.entries(CORE_SHIKI_LANG_ALIASES).map(
					([alias, canonical]) => `\t${JSON.stringify(alias)}: bundledLanguagesBase[${JSON.stringify(canonical)}],`,
				);
				return [
					`export const bundledLanguagesBase = {\n${baseEntries.join("\n")}\n};`,
					`export const bundledLanguagesAlias = {\n${aliasEntries.join("\n")}\n};`,
					"export const bundledLanguages = { ...bundledLanguagesBase, ...bundledLanguagesAlias };",
					`export const bundledLanguagesInfo = [\n${infoEntries.join("\n")}\n];`,
				].join("\n");
			}
			if (id === VIRTUAL_SHIKI_THEMES) {
				return "export const bundledThemesInfo = [];\nexport const bundledThemes = {};\n";
			}
			if (id === VIRTUAL_PIERRE_THEMES) {
				// Themes are likewise pre-resolved on the main thread and passed to workers via `resolvedThemes`.
				if (isWorker) {
					return [
						"const empty = { getTheme: () => undefined, listThemes: () => [] };",
						"export const createTheme = (t) => t;",
						"export const pierreThemes = empty;",
						"export const shikiThemes = empty;",
						"export const themes = empty;",
					].join("\n");
				}
				const themingDir = pierreThemesEntry ? dirname(pierreThemesEntry) : undefined;
				const createCollection =
					(await this.resolve("./modules/createThemeCollection.js", pierreThemesEntry))?.id ??
					(themingDir ? `${themingDir}/modules/createThemeCollection.js` : "@pierre/theming");
				const createThemeMod =
					(await this.resolve("./modules/createTheme.js", pierreThemesEntry))?.id ??
					(themingDir ? `${themingDir}/modules/createTheme.js` : "@pierre/theming");
				const pierreDark = (await this.resolve("@pierre/theme/pierre-dark", pierreThemesEntry))?.id ?? "@pierre/theme/pierre-dark";
				const pierreLight = (await this.resolve("@pierre/theme/pierre-light", pierreThemesEntry))?.id ?? "@pierre/theme/pierre-light";
				return [
					`import { createThemeCollection } from ${JSON.stringify(createCollection)};`,
					`import { createTheme } from ${JSON.stringify(createThemeMod)};`,
					"const pierreThemes = createThemeCollection({ themes: [",
					`\tcreateTheme({ name: "pierre-dark", collection: "pierre", colorScheme: "dark", displayName: "Pierre Dark", load: () => import(${JSON.stringify(pierreDark)}) }),`,
					`\tcreateTheme({ name: "pierre-light", collection: "pierre", colorScheme: "light", displayName: "Pierre Light", load: () => import(${JSON.stringify(pierreLight)}) }),`,
					"] });",
					'const shikiThemes = createThemeCollection({ themes: [] });',
					"const themes = createThemeCollection({ themes: [pierreThemes] });",
					"export { createTheme, pierreThemes, shikiThemes, themes };",
				].join("\n");
			}
			if (id === VIRTUAL_HIGHLIGHTS_STUB) {
				return [
					"export class LiveTokenizer { constructor() { throw new Error('@pierre/highlights disabled; use shiki-js'); } }",
					"export function codeToTokens() { throw new Error('@pierre/highlights disabled; use shiki-js'); }",
					"export function isSupportedLanguage() { return false; }",
					"export function registerLanguages() {}",
				].join("\n");
			}
			if (id === VIRTUAL_HIGHLIGHTS_THEMES_STUB) {
				return "export const themes = {};\n";
			}
			if (id === VIRTUAL_SHIKI_WASM_STUB) {
				return "export default {};\n";
			}
			if (id === VIRTUAL_SHIKI_ONIG_STUB) {
				return "export async function createOnigurumaEngine() { throw new Error('shiki-wasm disabled; use shiki-js'); }\n";
			}
			return undefined;
		},
	};
}

export default defineConfig(({ mode }) => ({
	base: "./",
	plugins: [
		shikiDietPlugin(),
		docsContent(),
		devPreview(mode),
		react(),
		babel({ presets: [reactCompilerPreset()] }),
		...(mode === "test" ? [] : [tailwindcss()]),
	],
	worker: {
		format: "es",
		plugins: () => [shikiDietPlugin({ worker: true })],
	},
	optimizeDeps: {
		exclude: ["@gkoreli/ghostty-vt-js"],
	},
	server: {
		// Herder worktrees live under `.git/`, which Vite's default deny list blocks for test modules.
		// Tests also read the logo's source of truth, `../../assets/pika-icon.svg`. Both modes serve `@pika/protocol`
		// (`../../packages/protocol/src`) and pnpm-symlinked `.wasm?url` assets under `../../node_modules`.
		fs:
			mode === "test" || mode === "mock"
				? { deny: [".env", ".env.*", "*.{crt,pem}"], allow: [".", "../../assets", "../../packages/protocol/src", "../../node_modules"] }
				: { allow: [".", "../../assets", "../../packages/protocol/src", "../../node_modules"] },
		proxy:
			mode === "mock"
				? undefined
				: {
						// `ws` for Workspace's socket, `/api/v1/node/connect`.
						"/api": { target: "http://127.0.0.1:7171", ws: true },
					},
	},
	build: {
		outDir: "dist",
		emptyOutDir: true,
		chunkSizeWarningLimit: 700,
		assetsInlineLimit: (filePath) => (filePath.endsWith(".wasm") ? false : undefined),
		// Minified builds drop license comments unless asked; keep them, such as the model marks' MIT notice.
		rolldownOptions: { output: { comments: { legal: true } } },
	},
	test: {
		environment: "jsdom",
		setupFiles: ["tests/setup.ts"],
		include: ["tests/**/*.test.{ts,tsx}"],
		css: false,
		testTimeout: 30_000,
	},
}));
