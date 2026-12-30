import { latexMain, latexModule, sourceFiles } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { fillLatexDocument, readLatexFiles, zipSources } from "../src/documents/modes/latex/files";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const PAPER = "\\DocumentMetadata{lang=en}\n\\documentclass{acmart}\n\\begin{document}é\\end{document}\n";
const file = (name: string, bytes: Uint8Array | string) => new File([bytes as Uint8Array<ArrayBuffer>], name);
const zip = (entries: Record<string, Uint8Array | string>, name = "paper.zip") =>
	file(
		name,
		zipSync(
			Object.fromEntries(
				Object.entries(entries).map(([path, content]) => [path, typeof content === "string" ? strToU8(content) : content]),
			),
		),
	);
const paths = (items: readonly { path: string }[]) => items.map((item) => item.path).sort();

describe("reading LaTeX files", () => {
	it("reads a project, without its folder, junk and results", async () => {
		const read = await readLatexFiles([
			zip({
				"p/main.tex": PAPER.replaceAll("\n", "\r\n"),
				"p/refs.bib": "@book{a,}",
				"p/fig/a.png": PNG,
				"p/main.pdf": PNG,
				"p/fig/main.pdf": PNG,
				"p/main.aux": "x",
				"p/main.log": "x",
				"p/main.bbl": "x",
				"p/main.synctex.gz": PNG,
				"p/.git/config": "x",
				"p/.DS_Store": PNG,
				"__MACOSX/p/._main.tex": PNG,
				"p/fig/old.eps": "%!PS",
				"p/data.xyz": new Uint8Array([0, 255]),
			}),
		]);
		expect(read.main).toBe("main.tex");
		expect(read.texts.find((item) => item.path === "main.tex")!.text).toBe(PAPER);
		expect(paths(read.texts)).toEqual(["main.tex", "refs.bib"]);
		expect(read.binaries.map(({ path, mimeType }) => [path, mimeType]).sort()).toEqual([
			["fig/a.png", "image/png"],
			["fig/main.pdf", "application/pdf"],
		]);
		expect(paths(read.skipped)).toEqual(["data.xyz", "fig/old.eps"]);
	});

	it("keeps a .bbl without a bibliography, and folders that are not the only one", async () => {
		const read = await readLatexFiles([zip({ "paper/x.tex": PAPER, "paper/x.bbl": "b", "code/a.sty": "s" })]);
		expect(paths(read.texts)).toEqual(["code/a.sty", "paper/x.bbl", "paper/x.tex"]);
		expect(read.main).toBe("paper/x.tex");
	});

	it("chooses the main file", async () => {
		const main = async (entries: Record<string, string>) => (await readLatexFiles([zip(entries)])).main;
		expect(await main({ "a.tex": "part", "b.tex": PAPER })).toBe("b.tex");
		expect(await main({ "a.tex": PAPER, "main.tex": PAPER })).toBe("main.tex");
		expect(await main({ "a.tex": "% \\documentclass{x}", "b.tex": PAPER })).toBe("b.tex");
		expect(await main({ "a.tex": "\\documentclass{standalone}", "z.tex": PAPER })).toBe("z.tex");
		await expect(readLatexFiles([zip({ "a.bib": "x" })])).rejects.toThrow(/no \.tex file/);
	});

	it("reads old encodings only where they are usual", async () => {
		const latin1 = new Uint8Array([...strToU8("\\documentclass{a} caf"), 0xe9]);
		const read = await readLatexFiles([
			zip({ "a.tex": latin1, "b.txt": latin1, "c.sty": new Uint8Array([0xe9, 0]) }),
			file("bom.tex", new Uint8Array([0xef, 0xbb, 0xbf, 65])),
		]);
		expect(read.texts.find((item) => item.path === "a.tex")!.text).toBe("\\documentclass{a} café");
		expect(read.texts.find((item) => item.path === "bom.tex")!.text).toBe("A");
		expect(paths(read.skipped)).toEqual(["b.txt", "c.sty"]);
	});

	it("leaves out names that lead outside or meet another", async () => {
		const read = await readLatexFiles([
			zip({
				"main.tex": PAPER,
				"../evil.tex": "x",
				"/etc/passwd": "x",
				"a\\..\\..\\b.tex": "x",
				"Fig.tex": "1",
				"fig.tex": "2",
				"w\\in.tex": "w",
			}),
		]);
		expect(paths(read.texts)).toEqual(["Fig.tex", "main.tex", "w/in.tex"]);
		expect(read.skipped).toHaveLength(4);
	});

	it("refuses zip bombs and broken files", async () => {
		// 201 entries of 1 MB that each announce it, of almost no compressed size.
		const zeros = new Uint8Array(1024 * 1024);
		const bomb = zip(Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`${i}.sty`, zeros])));
		await expect(readLatexFiles([bomb])).rejects.toThrow(/larger than 200 MB together/);
		await expect(readLatexFiles([zip(Object.fromEntries(Array.from({ length: 10_001 }, (_, i) => [`.${i}`, ""])))])).rejects.toThrow(
			/more than 10000 entries/,
		);
		await expect(readLatexFiles([zip(Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`${i}.tex`, "x"])))])).rejects.toThrow(
			/more than 500 files/,
		);
		await expect(readLatexFiles([zip({ "a.tex": "x".repeat(4 * 1024 * 1024) })])).rejects.toThrow(/text files are larger/);
		await expect(readLatexFiles([file("a.zip", "not a zip")])).rejects.toThrow(/not a readable \.zip/);
		const large = await readLatexFiles([zip({ "a.tex": "x", "b.png": new Uint8Array(21 * 1024 * 1024) })]);
		expect(large.skipped).toMatchObject([{ path: "b.png", reason: expect.stringContaining("20 MB") }]);
	});
});

describe("a LaTeX document from files", () => {
	async function open(): Promise<DocumentSession> {
		const session = createMemoryDocuments({ modules: [latexModule], seed: [{ id: "doc", type: "latex", title: "Paper" }] }).client.open(
			"doc",
		);
		await vi.waitFor(() => expect(session.connection.get().state).toBe("live"));
		return session;
	}

	it("comes out as it went in", async () => {
		const session = await open();
		const entries = { "paper.tex": PAPER, "parts/ü.tex": "part\n", "fig/a.png": PNG };
		await fillLatexDocument(session.doc, session, await readLatexFiles([zip(entries)]));
		await session.flush();
		expect(paths(sourceFiles(session.doc))).toEqual(["fig/a.png", "paper.tex", "parts/ü.tex"]);
		expect(latexMain(session.doc)).toMatchObject({ id: "main", path: "paper.tex" });
		const out = unzipSync(new Uint8Array(await (await zipSources(session)).arrayBuffer()));
		expect(Object.keys(out).sort()).toEqual(Object.keys(entries).sort());
		expect(strFromU8(out["paper.tex"]!)).toBe(PAPER);
		expect(out["fig/a.png"]).toEqual(PNG);
		session.close();
	});

	it("stays as it was when an upload fails", async () => {
		const session = await open();
		const before = latexMain(session.doc)!.text!.toString();
		vi.spyOn(session.assets, "upload").mockRejectedValue(new Error("full"));
		await expect(fillLatexDocument(session.doc, session, await readLatexFiles([zip({ "x.tex": PAPER, "a.png": PNG })]))).rejects.toThrow(
			"full",
		);
		expect(latexMain(session.doc)!.text!.toString()).toBe(before);
		session.close();
	});
});
