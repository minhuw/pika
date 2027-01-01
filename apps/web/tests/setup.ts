import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { installMatchMedia } from "./support/media";

// jsdom cannot fetch Vite's WASM URL. Initialize the real engine lazily in workers that import the loader.
vi.mock("@gkoreli/ghostty-vt-js/init", async (importOriginal) => {
	const loader = await importOriginal<typeof import("@gkoreli/ghostty-vt-js/init")>();
	const bytes = readFileSync(createRequire(import.meta.url).resolve("@gkoreli/ghostty-vt-js/wasm"));
	await loader.init(new WebAssembly.Module(new Uint8Array(bytes)));
	return loader;
});

/** Minimal Canvas2D stub for jsdom (`measureCellWithCanvas` and `CanvasRenderer` in `@gkoreli/ghostty-vt-js`). */
export function createCanvas2dStub(): CanvasRenderingContext2D {
	return {
		font: "",
		fillStyle: "",
		strokeStyle: "",
		textBaseline: "alphabetic",
		textAlign: "left",
		lineWidth: 1,
		globalAlpha: 1,
		imageSmoothingEnabled: true,
		measureText: (text: string) => ({
			width: text.length * 8,
			actualBoundingBoxAscent: 10,
			actualBoundingBoxDescent: 3,
		}),
		setTransform: () => {},
		save: () => {},
		restore: () => {},
		clearRect: () => {},
		fillRect: () => {},
		strokeRect: () => {},
		fillText: () => {},
		beginPath: () => {},
		closePath: () => {},
		rect: () => {},
		clip: () => {},
		fill: () => {},
		moveTo: () => {},
		lineTo: () => {},
		stroke: () => {},
		arc: () => {},
	} as unknown as CanvasRenderingContext2D;
}

HTMLCanvasElement.prototype.getContext = function getContext(contextId: string) {
	if (contextId === "2d") return createCanvas2dStub();
	return null;
} as HTMLCanvasElement["getContext"];

// jsdom has no element scrolling; virtualizers call scrollTo when jumping between prompts.
Element.prototype.scrollTo = function scrollTo(this: Element, options?: ScrollToOptions | number, y?: number) {
	const top = typeof options === "number" ? (y ?? 0) : (options?.top ?? this.scrollTop);
	this.scrollTop = top;
	this.dispatchEvent(new Event("scroll"));
} as Element["scrollTo"];

// Menus and lists keep their chosen item in view.
Element.prototype.scrollIntoView ??= () => {};

// jsdom has no ResizeObserver; terminal, editor, and layout views observe container size changes.
class NoopResizeObserver implements ResizeObserver {
	observe(): void {}
	unobserve(): void {}
	disconnect(): void {}
}

globalThis.ResizeObserver = NoopResizeObserver;
installMatchMedia(false);

beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
	globalThis.ResizeObserver = NoopResizeObserver;
	installMatchMedia(false);
	delete document.documentElement.dataset.theme;
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});
