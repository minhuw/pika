import { existsSync, readFileSync } from "node:fs";
import { Terminal } from "@gkoreli/ghostty-vt-js";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeChannel } from "../src/nodes/channel";
import { type FontSet, followFonts, MONO_FONT_FAMILY, SYMBOLS_FONT } from "../src/nodes/fonts";
import * as ghosttyHelpers from "../src/nodes/ghostty";
import { TERMINAL_OPTIONS, TerminalView } from "../src/nodes/TerminalView";
import { DEFAULT_HOME, makeTerminal } from "./support/workspace";

class FakeFonts implements FontSet {
	loaded = false;
	loads: string[] = [];
	#pending: { resolve: () => void; reject: (error: Error) => void }[] = [];
	#listeners = new Set<() => void>();
	load = (font: string) => (this.loads.push(font), new Promise<void>((resolve, reject) => this.#pending.push({ resolve, reject })));
	check = () => this.loaded;
	addEventListener = (_: "loadingdone", fn: () => void) => {
		this.#listeners.add(fn);
	};
	removeEventListener = (_: "loadingdone", fn: () => void) => {
		this.#listeners.delete(fn);
	};
	get listening() {
		return this.#listeners.size;
	}
	async finish(error?: Error) {
		this.loaded = !error;
		for (const p of this.#pending.splice(0)) error ? p.reject(error) : p.resolve();
		await Promise.resolve().then(() => {});
	}
	loadingDone = () => {
		for (const fn of this.#listeners) fn();
	};
}

describe("the symbols font", () => {
	const css = readFileSync("src/styles.css", "utf8");
	const face = /@font-face\s*{[^}]*font-family:\s*"Symbols Nerd Font Mono";[^}]*}/.exec(css)?.[0];
	it("is declared for the Private Use Area only, from a bundled file", () => {
		expect(face).toMatch(/unicode-range:\s*U\+E000-F8FF,\s*U\+F0000-FFFFD;/);
		const src = /src:\s*url\("\.\/([^"]+)"\)\s*format\("woff2"\)/.exec(face!)?.[1];
		expect([src, existsSync(`src/${src}`), existsSync("src/assets/fonts/LICENSE-SymbolsNerdFont.txt")]).toEqual([
			"assets/fonts/symbols-nerd-font-mono-pua.woff2",
			true,
			true,
		]);
	});
	it("comes after Google Sans Code and the system monospace fonts in the terminal, before the generic family", () => {
		const families = TERMINAL_OPTIONS.fontFamily.split(",").map((f) => f.trim());
		expect([SYMBOLS_FONT, TERMINAL_OPTIONS.fontFamily]).toEqual(["Symbols Nerd Font Mono", MONO_FONT_FAMILY]);
		expect([families.slice(0, 3), families.at(-2), families.at(-1)]).toEqual([
			['"Google Sans Code"', "ui-monospace", '"SF Mono"'],
			'"Symbols Nerd Font Mono"',
			"monospace",
		]);
	});
	it("bundles Google Sans and Google Sans Code offline under SIL OFL 1.1", () => {
		for (const fam of ['font-family: "Google Sans";', 'font-family: "Google Sans Code";']) expect(css).toContain(fam);
		for (const f of [
			"google-sans-latin-wght-normal.woff2",
			"google-sans-code-latin-wght-normal.woff2",
			"LICENSE-GoogleSans.txt",
			"LICENSE-GoogleSansCode.txt",
		])
			expect(existsSync(`src/assets/fonts/${f}`), f).toBe(true);
	});
});

describe("followFonts", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
	const start = (timeout?: number) => {
		const fonts = new FakeFonts(),
			ready = vi.fn(),
			changed = vi.fn();
		return { fonts, ready, changed, stop: followFonts(fonts, 13, { ready, changed }, timeout) };
	};
	it("opens once the fonts load, then reports each later face", async () => {
		const { fonts, ready, changed, stop } = start();
		expect(fonts.loads).toEqual([
			'13px "Google Sans Code", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas',
			'13px "Symbols Nerd Font Mono"',
		]);
		fonts.loadingDone();
		expect([ready.mock.calls.length, changed.mock.calls.length]).toEqual([0, 0]);
		await fonts.finish();
		expect(ready).toHaveBeenCalledTimes(1);
		fonts.loadingDone();
		expect(changed).toHaveBeenCalledTimes(1);
		stop();
		fonts.loadingDone();
		expect([changed.mock.calls.length, fonts.listening]).toEqual([1, 0]);
	});
	it.each([
		["the font is already loaded", () => Object.assign(new FakeFonts(), { loaded: true })],
		["without a font set", () => undefined],
	])("opens at once when %s", (_label, make) => {
		const fonts = make(),
			ready = vi.fn();
		followFonts(fonts, 13, { ready, changed: () => {} });
		expect(ready).toHaveBeenCalledTimes(1);
		if (fonts) expect(fonts.loads).toEqual([]);
	});
	it("opens without the fonts when they are slow, and redraws when they come", async () => {
		vi.useFakeTimers();
		const { fonts, ready, changed } = start(500);
		vi.advanceTimersByTime(499);
		expect(ready).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(ready).toHaveBeenCalledTimes(1);
		await fonts.finish();
		expect(ready).toHaveBeenCalledTimes(1);
		fonts.loadingDone();
		expect(changed).toHaveBeenCalledTimes(1);
	});
	it("opens, and says so, when a font fails to load", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { fonts, ready } = start();
		await fonts.finish(new Error("404"));
		expect(ready).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("fonts failed"), expect.any(Error));
	});
	it("does nothing once stopped before the fonts load", async () => {
		const { fonts, ready, stop } = start();
		stop();
		await fonts.finish();
		expect(ready).not.toHaveBeenCalled();
	});
});

describe("TerminalView fonts", () => {
	const fonts = new FakeFonts();
	const channel = {
		request: () => new Promise(() => {}),
		notify: () => Promise.resolve(),
		onEvent: () => () => {},
	} as unknown as NodeChannel;
	beforeEach(() => {
		fonts.loaded = false;
		fonts.loads = [];
		Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
	});
	afterEach(() => {
		delete (document as { fonts?: unknown }).fonts;
	});
	it("opens the terminal after its fonts load and rebuilds its font atlas, not remounts it, for a late face", async () => {
		const open = vi.spyOn(Terminal.prototype, "open");
		const rebuild = vi.spyOn(ghosttyHelpers, "rebuildFontAtlas");
		const view = render(
			<TerminalView
				channel={channel}
				terminal={makeTerminal("t1", { title: "", cwd: "/p", pid: 1, createdAt: 1, argv: ["pi"] })}
				theme="dark"
				home={DEFAULT_HOME}
				onKill={() => {}}
				onOpenFile={() => {}}
			/>,
		);
		expect(open).not.toHaveBeenCalled();
		await act(() => fonts.finish());
		expect([
			open.mock.calls.length,
			view.container.querySelector("[data-terminal-host] canvas") !== null,
			view.container.querySelector("[data-terminal-host] textarea") !== null,
		]).toEqual([1, true, true]);
		act(() => fonts.loadingDone());
		expect([rebuild.mock.calls.length, open.mock.calls.length]).toEqual([1, 1]);
		view.unmount();
		fonts.loadingDone();
		expect([rebuild.mock.calls.length, fonts.listening]).toEqual([1, 0]);
	});
});
