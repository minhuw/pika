import { Ghostty, getGhostty, type ITheme, init, type RGB, setGhosttyWasmUrl, type Terminal } from "@gkoreli/ghostty-vt-js";
import ghosttyWasmUrl from "@gkoreli/ghostty-vt-js/wasm?url";

let cachedGhostty: Ghostty | null = null;
let pendingGhostty: Promise<Ghostty> | null = null;

declare global {
	// Lazy synchronous WASM byte reader installed by `apps/web/tests/setup.ts` in Vitest jsdom workers.
	// Keeps non-terminal test workers at zero WASM/module overhead while allowing terminal tests to load synchronously.
	var __PIKA_READ_GHOSTTY_WASM_FOR_TEST__: (() => Uint8Array) | undefined;
}

function loadGhosttySyncFromBytes(bytes: Uint8Array): Ghostty {
	const mod = new WebAssembly.Module(bytes as BufferSource);
	const instance = new WebAssembly.Instance(mod, {});
	return Ghostty.fromInstance({ exports: instance.exports as unknown as Ghostty["exports"] });
}

/** Returns the already-initialized Ghostty instance synchronously, or null if WASM has not finished loading yet. */
export function getLoadedGhostty(): Ghostty | null {
	if (!cachedGhostty && import.meta.env?.VITEST && typeof globalThis.__PIKA_READ_GHOSTTY_WASM_FOR_TEST__ === "function") {
		cachedGhostty = loadGhosttySyncFromBytes(globalThis.__PIKA_READ_GHOSTTY_WASM_FOR_TEST__());
	}
	return cachedGhostty;
}

/** Installs or clears a pre-loaded Ghostty instance in tests. */
export function installLoadedGhosttyForTest(ghostty: Ghostty | null): void {
	cachedGhostty = ghostty;
	pendingGhostty = null;
}

async function loadGhosttyInVitest(): Promise<Ghostty> {
	if (typeof globalThis.__PIKA_READ_GHOSTTY_WASM_FOR_TEST__ === "function") {
		return loadGhosttySyncFromBytes(globalThis.__PIKA_READ_GHOSTTY_WASM_FOR_TEST__());
	}
	// Computed specifiers keep Node built-ins invisible to Vite/Rolldown browser builds.
	const fsSpec = "node:fs";
	const modSpec = "node:module";
	const [{ readFileSync }, { createRequire }] = await Promise.all([
		import(/* @vite-ignore */ fsSpec) as Promise<typeof import("node:fs")>,
		import(/* @vite-ignore */ modSpec) as Promise<typeof import("node:module")>,
	]);
	const require = createRequire(import.meta.url);
	return loadGhosttySyncFromBytes(readFileSync(require.resolve("@gkoreli/ghostty-vt-js/wasm")));
}

/**
 * Loads `libghostty-vt` WASM once and returns the shared `Ghostty` instance.
 *
 * In the browser (and Electron), loads via Vite's external `'self'` `?url` asset (never `data:` or `blob:` fetch,
 * which `connect-src 'self'` blocks). In Vitest/Node jsdom environments where `fetch` cannot read Vite `/@fs/` URLs,
 * reads the WASM bytes synchronously via `node:fs` and wraps them with `Ghostty.fromInstance`.
 */
export function ensureGhostty(): Promise<Ghostty> {
	const loaded = getLoadedGhostty();
	if (loaded) return Promise.resolve(loaded);
	if (!pendingGhostty) {
		pendingGhostty = (async () => {
			if (import.meta.env?.VITEST) {
				cachedGhostty = await loadGhosttyInVitest();
				return cachedGhostty;
			}
			setGhosttyWasmUrl(ghosttyWasmUrl);
			await init();
			cachedGhostty = getGhostty();
			return cachedGhostty;
		})().catch((error: unknown) => {
			pendingGhostty = null;
			throw error;
		});
	}
	return pendingGhostty;
}

function parseColorRgb(color: string | undefined): RGB | null {
	if (!color) return null;
	if (color.startsWith("#")) {
		let hex = color.slice(1);
		if (hex.length === 3) hex = `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
		if (hex.length !== 6) return null;
		const value = Number.parseInt(hex, 16);
		if (Number.isNaN(value)) return null;
		return { r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff };
	}
	const match = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(color);
	if (!match) return null;
	return {
		r: Number.parseInt(match[1]!, 10) & 0xff,
		g: Number.parseInt(match[2]!, 10) & 0xff,
		b: Number.parseInt(match[3]!, 10) & 0xff,
	};
}

/** Little-endian RGBA word matching `@gkoreli/ghostty-vt-js` `GpuFrame` color fields. */
function packRgba(rgb: RGB): number {
	return ((rgb.r & 0xff) | ((rgb.g & 0xff) << 8) | ((rgb.b & 0xff) << 16) | (255 << 24)) >>> 0;
}

function defaultIndexedColor(index: number): RGB {
	if (index < 16) return { r: 0, g: 0, b: 0 };
	if (index < 232) {
		const cube = [0, 95, 135, 175, 215, 255];
		const offset = index - 16;
		return {
			r: cube[Math.floor(offset / 36)]!,
			g: cube[Math.floor(offset / 6) % 6]!,
			b: cube[offset % 6]!,
		};
	}
	const channel = 8 + (index - 232) * 10;
	return { r: channel, g: channel, b: channel };
}

interface CanvasThemeRenderer {
	setTheme?: (theme: ITheme) => void;
}

interface GpuFrameTheme {
	defaultForeground?: number;
	defaultBackground?: number;
	cursorColor?: number;
	cursorAccent?: number;
	selectionBackground?: number;
	selectionForeground?: number;
}

interface GpuThemeRenderer {
	frame?: GpuFrameTheme;
}

const ANSI_KEYS = [
	"black",
	"red",
	"green",
	"yellow",
	"blue",
	"magenta",
	"cyan",
	"white",
	"brightBlack",
	"brightRed",
	"brightGreen",
	"brightYellow",
	"brightBlue",
	"brightMagenta",
	"brightCyan",
	"brightWhite",
] as const;

/**
 * Applies a theme update dynamically after `term.open(...)` without remounting the terminal.
 *
 * Updates `term.options.theme` in place (avoiding the library's Proxy setter warning while keeping `reset()`,
 * `restore()`, `CSI ? 996 n`, and renderer remounts in sync), pushes default colors into `wasmTerm`, updates both
 * Canvas2D (`setTheme`) and WebGL2 (`frame.*`), clears the surface, and triggers an immediate full repaint.
 */
export function applyTerminalTheme(term: Terminal, theme: ITheme): void {
	const currentTheme = term.options.theme as Record<string, string | undefined>;
	for (const key of Object.keys(currentTheme)) {
		if (!(key in theme)) delete currentTheme[key];
	}
	Object.assign(currentTheme, theme);

	const fg = parseColorRgb(theme.foreground);
	const bg = parseColorRgb(theme.background);
	const cursor = parseColorRgb(theme.cursor);
	const cursorAccent = parseColorRgb(theme.cursorAccent);
	const selectionBg = parseColorRgb(theme.selectionBackground);
	const selectionFg = parseColorRgb(theme.selectionForeground);

	const wasmTerm = term.wasmTerm;
	if (wasmTerm) {
		wasmTerm.setForegroundColor(fg);
		wasmTerm.setBackgroundColor(bg);
		wasmTerm.setCursorColor(cursor);
		if (ANSI_KEYS.some((key) => theme[key] !== undefined)) {
			const palette = Array.from({ length: 256 }, (_, index) => {
				const key = ANSI_KEYS[index];
				return (key ? parseColorRgb(theme[key]) : null) ?? defaultIndexedColor(index);
			});
			wasmTerm.setPalette(palette);
		}
	}

	const renderer = term.renderer;
	if (!renderer) return;

	const canvasRenderer = renderer as unknown as CanvasThemeRenderer;
	if (typeof canvasRenderer.setTheme === "function") {
		canvasRenderer.setTheme(theme);
	}

	const gpuRenderer = renderer as unknown as GpuThemeRenderer;
	if (gpuRenderer.frame) {
		if (fg) gpuRenderer.frame.defaultForeground = packRgba(fg);
		if (bg) gpuRenderer.frame.defaultBackground = packRgba(bg);
		if (cursor) gpuRenderer.frame.cursorColor = packRgba(cursor);
		if (cursorAccent) gpuRenderer.frame.cursorAccent = packRgba(cursorAccent);
		if (selectionBg) gpuRenderer.frame.selectionBackground = packRgba(selectionBg);
		if (selectionFg) gpuRenderer.frame.selectionForeground = packRgba(selectionFg);
	}

	renderer.clear();
	if (wasmTerm) {
		renderer.render(wasmTerm, true, term.viewportY, term);
	}
}

/**
 * Forces `@gkoreli/ghostty-vt-js` to re-measure cell metrics and rebuild its WebGL2 glyph atlas after a late
 * `document.fonts` `loadingdone` event. The options Proxy ignores equal values, so we toggle through an equivalent
 * trailing-space font string and restore `fontFamily`.
 */
export function rebuildFontAtlas(term: Terminal, fontFamily: string): void {
	term.options.fontFamily = `${fontFamily} `;
	term.options.fontFamily = fontFamily;
}
