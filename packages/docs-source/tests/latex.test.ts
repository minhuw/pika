import { DocumentError, type DocumentOutputReport } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addSourceFile, latexKeys, latexMain, latexModule, latexOutline, resolveFileAnchor, revisionOf, setLatexMain, sourceFiles, typstModule } from "../src/index.ts";

const make = (source?: string, title = "T") => {
	const doc = new Y.Doc();
	latexModule.initialize(doc, { title, ...(source !== undefined && { source }) });
	return doc;
};
const agent = { sessionId: "s1", name: "Atlas" };
const report = (revision: string): DocumentOutputReport => ({ revision, ok: false, at: 1, engine: "Tectonic", problems: [{ severity: "error", message: "Bad", hints: [], address: "main.tex:3" }] });

describe("latex document", () => {
	it("starts with a document that has its title escaped", () => {
		expect(latexMain(make(undefined, "50% of A&B \\ x_1"))!.text!.toString()).toContain("\\title{50\\% of A\\&B \\textbackslash{} x\\_1}");
	});
	it("takes only a .tex file as the main one, and guesses the whole document", () => {
		const doc = make("% \\documentclass{no}\nonly a part");
		const bib = addSourceFile(doc, "a.bib", "@misc{x,}");
		addSourceFile(doc, "paper.tex", "\\documentclass{article}");
		expect(() => setLatexMain(doc, bib)).toThrow(DocumentError);
		doc.getMap("latex").delete("main");
		expect(latexMain(doc)!.path).toBe("paper.tex");
	});
	it("lets an agent add a figure and edit a part", () => {
		const doc = make();
		const result = latexModule.apply(doc, [
			{ op: "add_file", address: "figures/a.pdf", asset: "a".repeat(64), mimeType: "application/pdf", size: 3 },
			{ op: "create_file", address: "parts/b.tex", content: "\\section{B}\n" },
			{ op: "replace", address: "parts/b.tex", expected: "{B}", content: "{C}" },
		]);
		expect(result.anchors.at(-1)).toMatchObject({ kind: "range", label: "parts/b.tex, line 1" });
		expect(sourceFiles(doc).map((file) => file.path)).toEqual(["figures/a.pdf", "main.tex", "parts/b.tex"]);
	});
	it("anchors rewrite edits tightly to the changed line instead of line 1 / whole file", () => {
		const source = [
			"\\documentclass{article}",
			"\\title{Demo}",
			"\\begin{document}",
			"\\maketitle",
			"Old result is 42.",
			"\\end{document}",
			"",
		].join("\n");
		const doc = make(source);
		const next = source.replace("Old result is 42.", "New result is 42.");
		const result = latexModule.apply(doc, [{ op: "rewrite", address: "main.tex", base: revisionOf(source), content: next }]);
		expect(result.summary).toBe("Edited main.tex, line 5");
		expect(result.anchors).toHaveLength(1);
		expect(result.anchors[0]).toMatchObject({ kind: "range", label: "main.tex, line 5", quote: "New" });
		const resolved = resolveFileAnchor(doc, result.anchors[0]!);
		expect(resolved).not.toBeNull();
		expect(next.slice(resolved!.from, resolved!.to)).toBe("New");
		expect(latexModule.resolveAnchor(doc, result.anchors[0]!)).toMatchObject({
			state: "attached",
			address: "main.tex:5-5",
			label: "main.tex, line 5",
			excerpt: "New",
		});
	});
	it("keeps a resolvable deletion anchor and true line number for pure deletions via replace and rewrite", () => {
		const source = [
			"\\documentclass{article}",
			"\\usepackage{lmodern}",
			"\\begin{document}",
			"Keep alpha.",
			"Delete me.",
			"Keep beta.",
			"\\end{document}",
			"",
		].join("\n");
		// 1. Deleting a line with `replace` (content: "")
		const doc1 = make(source);
		const delReplace = latexModule.apply(doc1, [{ op: "replace", address: "main.tex", expected: "Delete me.\n", content: "" }]);
		expect(delReplace.summary).toBe("Edited main.tex, line 5");
		expect(delReplace.anchors).toHaveLength(1);
		expect(delReplace.anchors[0]).toMatchObject({ kind: "range", label: "main.tex, line 5" });
		const place1 = resolveFileAnchor(doc1, delReplace.anchors[0]!);
		expect(place1).not.toBeNull();
		expect(place1!.to).toBeGreaterThan(place1!.from);
		expect(latexModule.resolveAnchor(doc1, delReplace.anchors[0]!)).toMatchObject({
			state: "attached",
			address: "main.tex:5-5",
			label: "main.tex, line 5",
		});

		// 2. Deleting a line with `rewrite`
		const doc2 = make(source);
		const withoutLmodern = source.replace("\\usepackage{lmodern}\n", "");
		const delRewrite = latexModule.apply(doc2, [{ op: "rewrite", address: "main.tex", base: revisionOf(source), content: withoutLmodern }]);
		expect(delRewrite.summary).toBe("Edited main.tex, line 2");
		expect(delRewrite.anchors).toHaveLength(1);
		expect(delRewrite.anchors[0]).toMatchObject({ kind: "range", label: "main.tex, line 2" });
		expect(latexModule.resolveAnchor(doc2, delRewrite.anchors[0]!)).toMatchObject({
			state: "attached",
			address: "main.tex:2-2",
			label: "main.tex, line 2",
		});

		// 3. Deleting line content while keeping its newline stays anchored on that empty line
		const doc3 = make("line1\nremove\nline3\n");
		const delEmpty = latexModule.apply(doc3, [{ op: "replace", expected: "remove", content: "" }]);
		expect(delEmpty.summary).toBe("Edited main.tex, line 2");
		expect(delEmpty.anchors).toHaveLength(1);
		expect(latexModule.resolveAnchor(doc3, delEmpty.anchors[0]!)).toMatchObject({
			state: "attached",
			address: "main.tex:2-2",
			label: "main.tex, line 2",
		});

		// 4. Deleting at the end of a line and deleting all content of a file
		const doc4 = make("line1\nfoo bar\nline3\n");
		const delEol = latexModule.apply(doc4, [{ op: "replace", expected: " bar", content: "" }]);
		expect(delEol.summary).toBe("Edited main.tex, line 2");
		expect(latexModule.resolveAnchor(doc4, delEol.anchors[0]!)).toMatchObject({ state: "attached", address: "main.tex:2-2", label: "main.tex, line 2" });

		const doc5 = make("only line");
		const delAll = latexModule.apply(doc5, [{ op: "replace", expected: "only line", content: "" }]);
		expect(delAll.summary).toBe("Edited main.tex, line 1");
		expect(delAll.anchors).toEqual([]);

		// 5. Pure deletion through the document authority preserves a resolvable change anchor
		const memory = createMemoryDocuments({ modules: [latexModule], seed: [{ id: "doc-del", type: "latex", title: "D", source }] });
		const { change } = memory.agent(agent).edit("doc-del", [{ op: "replace", expected: "Delete me.\n", content: "" }]);
		expect(change.summary).toBe("Edited main.tex, line 5");
		expect(change.anchors).toHaveLength(1);
		expect(latexModule.resolveAnchor(memory.authority("doc-del").doc, change.anchors[0]!)).toMatchObject({
			state: "attached",
			address: "main.tex:5-5",
			label: "main.tex, line 5",
		});
	});
	it("documents Tectonic's TU Latin Modern default and fits its help into the limit", () => {
		expect(latexModule.help).toContain("Latin Modern");
		expect(latexModule.help).toContain("\\usepackage{lmodern}");
		expect(latexModule.help).toContain("fontspec");
		expect(new TextEncoder().encode(latexModule.help).length).toBeLessThanOrEqual(6 * 1024);
	});
});

describe("latex structure", () => {
	it("reads headings with their places, and none from comments", () => {
		const source = "% \\section{No}\n\\section*{A \\emph{big} \\& bold}\\label{a}\n50\\% \\subsection[short]{B {nested}}\n\\section{open";
		const outline = latexOutline(source);
		expect(outline.map(({ level, title }) => [level, title])).toEqual([[1, "A big & bold"], [2, "B nested"]]);
		expect(source.slice(outline[0]!.start, outline[0]!.end)).toBe("\\section*{A \\emph{big} \\& bold}");
		expect(latexOutline("")).toEqual([]);
	});
	it("collects labels and citation keys", () => {
		const doc = make("\\label{fig:a}\n% \\label{no}\n\\bibitem[x]{Old99}");
		addSourceFile(doc, "refs.bib", "@string{x = 1}\n@Article{Knuth97,\n title={T}}\n@misc( Lamport , a=1)");
		expect(latexKeys(sourceFiles(doc))).toEqual({ labels: ["fig:a"], citations: ["Knuth97", "Lamport", "Old99"] });
	});
});

describe("output of a compilation", () => {
	it("is kept beside the content, and says when it is older than that", async () => {
		const memory = createMemoryDocuments({ modules: [latexModule, typstModule], seed: [{ id: "doc-l", type: "latex", title: "L" }, { id: "doc-t", type: "typst", title: "T" }] });
		const session = memory.client.open("doc-l");
		await expect.poll(() => session.connection.get().state).toBe("live");
		expect(memory.agent(agent).output("doc-l")).toEqual({ state: "none" });
		const versions = (await session.listVersions()).items.length;
		await session.output!.report(report(latexModule.outputRevision!(session.doc)));
		expect(memory.agent(agent).output("doc-l")).toMatchObject({ state: "current", report: { problems: [{ address: "main.tex:3" }] } });
		expect(await session.output!.load()).toBeUndefined();
		await session.output!.save(new Uint8Array([1, 2]));
		await session.output!.save(new Uint8Array([3]));
		expect(await session.output!.load()).toEqual(new Uint8Array([3]));
		expect((await session.listVersions()).items).toHaveLength(versions);
		memory.agent(agent).edit("doc-l", [{ op: "insert", after: "\\maketitle\n", content: "x" }]);
		expect(memory.agent(agent).output("doc-l").state).toBe("outdated");
		await expect(session.output!.report({ ...report("r"), problems: [{ message: 1 }] } as never)).rejects.toThrow(/Malformed/);
		expect(() => memory.agent(agent).output("doc-t")).toThrow(/not compiled/);
		session.close();
	});
});
