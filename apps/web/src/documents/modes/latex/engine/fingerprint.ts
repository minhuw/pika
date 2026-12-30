/**
 * A hash of what a page looks like, from the drawing instructions pdf.js makes of it. They are the whole page but for
 * three things, which enter in another way: fonts by their name, figures and font files by what the document has.
 * The bytes of the PDF would not do: every compilation numbers objects anew and changes the subsets of fonts.
 * When in doubt the hash changes, which costs one more drawing; a page that looks different never keeps its hash.
 */
import type { OPS, PDFPageProxy } from "pdfjs-dist";

const PRIME_A = 0x01000193;
const PRIME_B = 0x85ebca6b;

/** 64 bits, not against an adversary: a collision would only leave an old picture of the owner's own page. */
class Hash {
	#a = 0x811c9dc5;
	#b = 0x1b873593;
	readonly #float = new Float64Array(1);
	readonly #words = new Uint32Array(this.#float.buffer);

	word(value: number): void {
		this.#a = Math.imul(this.#a ^ value, PRIME_A);
		this.#a ^= this.#a >>> 15;
		this.#b = Math.imul(this.#b ^ value, PRIME_B);
		this.#b ^= this.#b >>> 13;
	}
	number(value: number): void {
		this.#float[0] = value;
		this.word(this.#words[0]!);
		this.word(this.#words[1]!);
	}
	text(value: string): void {
		this.word(value.length);
		for (let at = 0; at < value.length; at++) this.word(value.charCodeAt(at));
	}
	toString(): string {
		return (this.#a >>> 0).toString(16).padStart(8, "0") + (this.#b >>> 0).toString(16).padStart(8, "0");
	}
}

/** Names pdf.js gives to fonts, images, masks and patterns; it counts them, so they say nothing. */
const OBJECT_NAME = /^(?:g_d\d+_|(?:img|mask|pattern)_)/;

interface Glyph {
	/** Its code in the PDF: for the fonts of XeTeX the number of the glyph in the whole font. */
	originalCharCode?: number;
	unicode: string;
	width: number;
	/** Which one follows from the code. */
	accent?: { offset: unknown } | null;
	vmetric: unknown;
}

export class Fingerprint {
	readonly #ops: typeof OPS;
	readonly #resources: { figures: string; fonts: string };

	constructor(ops: typeof OPS, resources: { figures: string; fonts: string }) {
		this.#ops = ops;
		this.#resources = resources;
	}

	async of(page: PDFPageProxy): Promise<string> {
		const { fnArray, argsArray } = await page.getOperatorList();
		const hash = new Hash();
		for (const side of page.view) hash.number(side);
		hash.number(page.rotate);
		hash.text(this.#resources.fonts);
		let figures = false;

		const object = (name: string): void => {
			const store = name.startsWith("g_") ? page.commonObjs : page.objs;
			// The images of a page can still be on their way.
			const value: unknown = store.has(name) ? store.get(name) : undefined;
			if (value && typeof value === "object" && "loadedName" in value) {
				const font = value as { name?: string; loadedName: string; bold?: boolean; italic?: boolean };
				if (!font.name) throw new Error("pdf.js does not name the fonts of the page");
				// A subset has six arbitrary letters before its name.
				return hash.text(font.name.replace(/^[A-Z]{6}\+/, ""));
			}
			if (name.includes("pattern_") && value)
				return walk(typeof (value as { getIR?: unknown }).getIR === "function" ? (value as { getIR(): unknown }).getIR() : value);
			figures = true;
		};
		const walk = (value: unknown): void => {
			if (typeof value === "number") return hash.number(value);
			if (typeof value === "string") return OBJECT_NAME.test(value) ? object(value) : hash.text(value);
			if (value === null || typeof value !== "object") return hash.text(String(value));
			if (ArrayBuffer.isView(value)) {
				if (value instanceof DataView) throw new Error("pdf.js gave an unknown kind of data");
				const numbers = value as unknown as ArrayLike<number>;
				hash.word(numbers.length);
				for (let at = 0; at < numbers.length; at++) hash.number(numbers[at]!);
				return;
			}
			if (Array.isArray(value)) {
				hash.word(value.length);
				for (const item of value) walk(item);
				return;
			}
			if ("fontChar" in value) {
				const glyph = value as unknown as Glyph;
				// Not `fontChar`: pdf.js counts the glyphs of the subset for it, so a new letter on one page changes it on all.
				if (glyph.originalCharCode === undefined) throw new Error("pdf.js does not number the glyphs of the page");
				hash.number(glyph.originalCharCode);
				hash.text(glyph.unicode);
				hash.number(glyph.width);
				if (glyph.accent) walk(glyph.accent.offset);
				if (glyph.vmetric) walk(glyph.vmetric);
				return;
			}
			if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
				// A decoded image, a path of the browser: they do not tell what is in them.
				figures = true;
				return;
			}
			for (const [key, item] of Object.entries(value)) {
				hash.text(key);
				walk(item);
			}
		};

		const { dependency, beginMarkedContent, beginMarkedContentProps, endMarkedContent, beginAnnotation, paintFormXObjectBegin } = this.#ops;
		for (let at = 0; at < fnArray.length; at++) {
			const op = fnArray[at]!;
			const args = argsArray[at] as unknown[] | null;
			// Tags for accessibility; only optional content changes what is seen.
			if (
				op === dependency ||
				op === beginMarkedContent ||
				op === endMarkedContent ||
				(op === beginMarkedContentProps && args?.[0] !== "OC")
			)
				continue;
			hash.word(op);
			// An included PDF; its fonts can have the name of others.
			if (op === paintFormXObjectBegin) figures = true;
			// The first argument is the number of an object.
			walk(op === beginAnnotation ? args?.slice(1) : args);
		}
		if (figures) hash.text(this.#resources.figures);
		return hash.toString();
	}
}
