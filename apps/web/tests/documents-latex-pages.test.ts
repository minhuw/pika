import { readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { createPdfReader } from "../src/documents/modes/latex/engine/pdf";
import { documentPath, parseSyncTex, readSyncTex } from "../src/documents/modes/latex/engine/synctex";

const fixtures = path.join(import.meta.dirname, "documents-latex-fixtures");
const bytesOf = (name: string) => new Uint8Array(readFileSync(path.join(fixtures, name)));
/** Compiled by Tectonic from `main.tex` and `parts/method.tex` beside it. */
const FILES = ["main.tex", "parts/method.tex"];

describe("SyncTeX", () => {
	const lines = new Map(FILES.map((file) => [file, readFileSync(path.join(fixtures, file), "utf8").split("\n")]));
	const lineOf = (file: string, text: string) => lines.get(file)!.findIndex((line) => line.includes(text)) + 1;

	it("finds a line on the page, and the line again from there", async () => {
		const places = await readSyncTex(bytesOf("main.synctex.gz"), FILES);
		expect(places.pages).toBe(2);
		for (const [file, text, page] of [
			["main.tex", "\\section{Start}", 0],
			["main.tex", "The first paragraph", 0],
			["main.tex", "it is broken", 0],
			["main.tex", "See \\url", 0],
			["parts/method.tex", "This text is", 1],
			["parts/method.tex", "Another thing", 1],
		] as const) {
			const line = lineOf(file, text);
			const rects = places.locate(file, line, line, 50);
			expect(rects.length, text).toBeGreaterThan(0);
			for (const rect of rects) {
				expect(rect.page, text).toBe(page);
				expect(rect.x + rect.width).toBeLessThan(612);
				expect(rect.y + rect.height).toBeLessThan(792);
			}
			const { x, y, width, height } = rects[0]!;
			expect(places.hit(page, x + width / 2, y + height / 2), text).toEqual({ path: file, line });
		}
	});

	it("gives nothing for a comment, an empty margin, a header, or an unknown file or page", async () => {
		const places = await readSyncTex(bytesOf("main.synctex.gz"), FILES);
		const comment = lineOf("main.tex", "% A comment");
		expect(places.locate("main.tex", comment, comment, 9)).toEqual([]);
		expect(places.hit(0, 300, 500)).toBeNull();
		expect(places.hit(9, 300, 300)).toBeNull();
		expect(places.locate("other.tex", 1, 99, 9)).toEqual([]);
		expect(places.locate("main.tex", 1, 99, 3)).toHaveLength(3);
		expect((await readSyncTex(bytesOf("main.synctex.gz"), [])).hit(0, 200, 270)).toBeNull();
	});

	it("maps paths by their longest end", () => {
		const files = new Set(["a.tex", "parts/a.tex"]);
		expect(documentPath("/work/doc/./parts/../parts/a.tex", files)).toBe("parts/a.tex");
		expect(documentPath("/work/doc/a.tex", files)).toBe("a.tex");
		expect(documentPath("/work/xa.tex", files)).toBeUndefined();
	});

	it("applies units and offsets, reads repeated positions, and skips forms", () => {
		const point = 65_781.76;
		const text = `SyncTeX Version:1\nInput:1:/w/main.tex\nMagnification:2000\nUnit:1\nX Offset:${Math.round(point)}\nY Offset:0\nContent:\n{1\n[1,9:0,0:0,0,0\n(1,2:${Math.round(10 * point)},${Math.round(50 * point)}:${Math.round(100 * point)},${Math.round(5 * point)},0\ng1,3:${Math.round(60 * point)},=\n)\n]\n<1\n(1,4:0,0:9999999,9999999,0\n)\n>\n}1\n`;
		const [rect] = parseSyncTex(text, ["main.tex"]).locate("main.tex", 3, 3, 9);
		expect(rect).toMatchObject({ page: 0 });
		expect([rect!.x, rect!.y, rect!.width, rect!.height].map(Math.round)).toEqual([22, 90, 100, 10]);
		expect(parseSyncTex(text, ["main.tex"]).locate("main.tex", 4, 4, 9)).toEqual([]);
	});

	/** Records in points; `|` ends each. File 1 is main.tex and file 2 is not part of the document. */
	const pageOf = (records: string) => {
		const scaled = records.replace(/(?<=[:,])(-?\d+)(?=[:,|])/g, (all, number: string, at: number) =>
			records.lastIndexOf("|", at) > records.lastIndexOf(":", at) ? all : String(Math.round(Number(number) * 65_781.76)),
		);
		return parseSyncTex(`Input:1:/w/main.tex\nInput:2:/w/main.bbl\nContent:\n{1\n${scaled.replaceAll("|", "\n")}}1\n`, ["main.tex"]);
	};
	/** Two columns, which TeX put together while it read line 90, around line 5 on the left and the bibliography on the right. */
	const COLUMNS =
		"[1,90:0,700:600,700,0|(1,90:50,700:500,600,0|[1,90:50,700:240,600,0|(1,5:50,110:240,10,0|g1,5:150,110|g1,5:290,110|)|]|g1,90:310,700|[1,90:310,700:240,600,0|(2,7:310,110:240,10,0|g2,7:400,110|)|]|)|]|";

	it("does not take the frame of a page for something the line at its end made", () => {
		const places = pageOf(COLUMNS);
		expect(places.locate("main.tex", 90, 90, 9)).toEqual([]);
		expect(places.locate("main.tex", 5, 5, 9)).toHaveLength(1);
		expect(places.hit(0, 100, 105)).toEqual({ path: "main.tex", line: 5 });
		expect(places.hit(0, 100, 400)).toBeNull();
	});

	it("leads nowhere from text that another file made", () => {
		expect(pageOf(COLUMNS).hit(0, 350, 105)).toBeNull();
	});

	it("gives a place once, however many boxes are around it", () => {
		const places = pageOf(
			"[1,1:0,700:600,700,0|(1,5:50,110:240,10,0|(1,5:50,110:240,10,0|(1,5:50,110:90,10,0|g1,5:140,110|)|g1,5:290,110|)|g1,5:290,110|)|]|",
		);
		expect(places.locate("main.tex", 5, 5, 9)).toHaveLength(1);
	});

	it("does not believe the line of a strut", () => {
		const places = pageOf(
			"[1,90:0,700:600,700,0|(1,5:50,110:240,10,0|g1,5:150,110|r1,90:200,110:0,8,2|g1,5:200,110|)|(1,6:50,130:240,10,0|g1,6:290,130|)|]|",
		);
		expect(places.hit(0, 190, 105)).toEqual({ path: "main.tex", line: 5 });
	});

	it("survives damaged files", async () => {
		const whole = gunzipSync(bytesOf("main.synctex.gz")).toString();
		for (let seed = 1; seed < 40; seed++) {
			let state = seed;
			const random = (below: number) => (state = (state * 48_271) % 2_147_483_647) % below;
			let text = whole.slice(0, random(whole.length));
			for (let i = 0; i < 30; i++) {
				const at = random(text.length + 1);
				text = text.slice(0, at) + String.fromCharCode(random(130)) + text.slice(at + random(3));
			}
			const places = parseSyncTex(text, FILES);
			places.hit(0, 200, 200);
			for (const rect of places.locate("main.tex", 1, 99, 99))
				expect(Number.isFinite(rect.x + rect.y + rect.width + rect.height)).toBe(true);
		}
		expect(parseSyncTex("{99999999999\n(1,1:1,1:1,1,1\n", FILES).pages).toBe(0);
		await expect(readSyncTex(gzipSync("x").subarray(0, 12), FILES)).rejects.toThrow();
	});
});

describe("PDF pages", () => {
	let reader: ReturnType<typeof createPdfReader>;
	beforeAll(async () => {
		// Node has no worker for it, so pdf.js reads in this thread.
		(globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs" as string);
		const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
		class NoFiles {
			fetch(): never {
				throw new Error("Nothing is needed for this PDF");
			}
		}
		reader = createPdfReader(async () => ({ ...pdfjs, BundledFiles: NoFiles }) as never);
	});
	const open = (name: string, figures = "a", fonts = "") => reader.open(bytesOf(name), { figures, fonts });
	const hashes = async (...args: Parameters<typeof open>) => (await open(...args)).pages.map((page) => page.hash);

	it("changes the hash of a page only when it looks different", async () => {
		const before = await hashes("main.pdf");
		expect(before).toHaveLength(2);
		expect(await hashes("main.pdf")).toEqual(before);
		const edited = await hashes("edited.pdf");
		expect(edited[0]).toBe(before[0]);
		expect(edited[1]).not.toBe(before[1]);
	});

	it("changes the hash of pages with figures when a figure changed, and of all when a font did", async () => {
		const before = await hashes("main.pdf");
		const figure = await hashes("main.pdf", "b");
		expect(figure[0]).toBe(before[0]);
		expect(figure[1]).not.toBe(before[1]);
		const font = await hashes("main.pdf", "a", "f");
		expect(font[0]).not.toBe(before[0]);
	});

	it("follows links to the web and inside the document", async () => {
		const pdf = await open("main.pdf");
		expect(pdf.pages[0]).toMatchObject({ width: 612, height: 792 });
		expect(await pdf.link(0, 200, 289)).toEqual({ kind: "url", url: "https://example.org/a" });
		const inside = await Promise.all(Array.from({ length: 80 }, (_, i) => pdf.link(0, 280 + i * 2, 289)));
		expect(inside.find((hit) => hit?.kind === "page")).toMatchObject({ page: 1, x: expect.any(Number), y: expect.any(Number) });
		expect(await pdf.link(0, 10, 10)).toBeNull();
		pdf.close();
		expect(await pdf.link(0, 200, 289)).toBeNull();
		expect(await pdf.draw(0, new AbortController().signal, 1)).toBeNull();
	});

	it("rejects what is not a PDF", async () => {
		await expect(reader.open(new TextEncoder().encode("no pdf"), { figures: "", fonts: "" })).rejects.toThrow();
	});
});
