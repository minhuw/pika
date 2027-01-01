import { existsSync, readFileSync } from "node:fs";
import { Terminal } from "@gkoreli/ghostty-vt-js";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeChannel } from "../src/nodes/channel";
import { type FontSet, MONO_FONT_FAMILY, SYMBOLS_FONT, waitForTerminalFonts } from "../src/nodes/fonts";
import { TERMINAL_OPTIONS, TerminalView } from "../src/nodes/TerminalView";
import { createCanvas2dStub } from "./setup";
import { DEFAULT_HOME, makeTerminal } from "./support/workspace";

class FakeFonts implements FontSet {
	loaded = false;
	loads: string[] = [];
	#pending: { resolve: () => void; reject: (error: Error) => void }[] = [];
	#listeners = new Set<(event: Event) => void>();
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
	loadingDone = (family: string = SYMBOLS_FONT) => {
		const event = Object.assign(new Event("loadingdone"), { fontfaces: [{ family }] });
		for (const fn of this.#listeners) fn(event);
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

describe("waitForTerminalFonts", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
	const start = (timeout?: number) => {
		const fonts = new FakeFonts(),
			ready = vi.fn();
		return { fonts, ready, stop: waitForTerminalFonts(fonts, 13, ready, timeout) };
	};
	it("opens once the fonts load", async () => {
		const { fonts, ready } = start();
		expect(fonts.loads).toEqual([
			'13px "Google Sans Code", ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas',
			'13px "Symbols Nerd Font Mono"',
		]);
		expect(ready).not.toHaveBeenCalled();
		await fonts.finish();
		expect(ready).toHaveBeenCalledTimes(1);
	});
	it.each([
		["the font is already loaded", () => Object.assign(new FakeFonts(), { loaded: true })],
		["without a font set", () => undefined],
	])("opens at once when %s", (_label, make) => {
		const fonts = make(),
			ready = vi.fn();
		waitForTerminalFonts(fonts, 13, ready);
		expect(ready).toHaveBeenCalledTimes(1);
		if (fonts) expect(fonts.loads).toEqual([]);
	});
	it("opens only once even when the fonts arrive after the timeout", async () => {
		vi.useFakeTimers();
		const { fonts, ready } = start(500);
		vi.advanceTimersByTime(499);
		expect(ready).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(ready).toHaveBeenCalledTimes(1);
		await fonts.finish();
		expect(ready).toHaveBeenCalledTimes(1);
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
	it("remeasures the open terminal for a late terminal font and ignores unrelated faces", async () => {
		const open = vi.spyOn(Terminal.prototype, "open");
		const context = createCanvas2dStub();
		const measure = vi.spyOn(context, "measureText");
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((kind) => (kind === "2d" ? context : null));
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
		measure.mockClear();
		act(() => fonts.loadingDone("Unrelated Font"));
		expect(measure).not.toHaveBeenCalled();
		act(() => fonts.loadingDone(SYMBOLS_FONT));
		expect(measure).toHaveBeenCalled();
		expect(open).toHaveBeenCalledTimes(1);
		view.unmount();
		measure.mockClear();
		fonts.loadingDone(SYMBOLS_FONT);
		expect(measure).not.toHaveBeenCalled();
		expect(fonts.listening).toBe(0);
	});
});
