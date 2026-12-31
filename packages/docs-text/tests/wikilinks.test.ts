import type { Node } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import { extractDocumentLinks } from "../src/index.ts";
import {
	documentLinkMark,
	insertDocumentLink,
	insertWikilink,
	RichDocument,
	resolveWikilink,
	sameContent,
	schema,
	toMarkdown,
	wikilinkNode,
	writeEdit,
} from "../src/rich/index.ts";
import { random } from "./support/corpus.ts";
import { randomEdit } from "./support/edits.ts";
import { richLinks, targetOf } from "./support/links.ts";

const ID = "doc_AbCdEfGhIjKlMnOpQrStUv";
const HREF = `doc:cloud:${ID}`;

function find(doc: Node, what: string): number {
	let found = -1;
	doc.descendants((node, pos) => {
		if (found >= 0) return;
		if (node.attrs.raw === what) found = pos;
		else if (node.isText && node.text?.includes(what)) found = pos + node.text.indexOf(what);
	});
	if (found < 0) throw new Error(`no ${what}`);
	return found;
}

/** Edits a source in the rich view; what is written has to be read as the view then is. */
function edit(source: string, change: (tr: EditorState["tr"]) => EditorState["tr"] | undefined): string {
	const rich = RichDocument.parse(source);
	const tr = change(EditorState.create({ doc: rich.doc }).tr);
	if (!tr) throw new Error("no edit");
	const written = writeEdit(rich, tr.doc);
	if (!written) return source;
	expect(sameContent(RichDocument.parse(written.next.source).doc, written.next.doc)).toBe(true);
	expect(richLinks(written.next.source)).toEqual(extractDocumentLinks(written.next.source).map(targetOf));
	return written.next.source;
}

/** Writes every block again, without its old source. */
const again = (source: string) => toMarkdown(RichDocument.parse(source).doc);

describe("a wikilink in the rich view", () => {
	it("is one node that holds its source", () => {
		const { doc } = RichDocument.parse("a **[[Note#Part|name]]** b\n");
		const node = doc.nodeAt(find(doc, "[[Note#Part|name]]"));
		expect(node?.type.name).toBe("wikilink");
		expect(node?.attrs).toEqual({ target: "Note", heading: "Part", alias: "name", raw: "[[Note#Part|name]]" });
		expect(node?.isAtom && node.isInline).toBe(true);
		expect(node?.marks.map((mark) => mark.type.name)).toEqual(["strong"]);
		expect(doc.textContent).toBe("a [[Note#Part|name]] b");
	});
	it.each([
		"\\*x\\* [[Foo]]\n",
		"\\- [[Foo]]\n",
		"[[Foo]] \\[\\[Bar\\]\\] \\*x\\*\n",
		"[[ Foo #  h |  a ]] \\_x\\_\n",
		"[[Foo]] [Foo][Foo] \\*x\\*\n\n[Foo]: https://example.com\n",
		"| a | \\*b\\* |\n| --- | --- |\n| [[Note\\|alias]] | **[[N#h\\|a]]** |\n",
		`[Title](${HREF}) \\*x\\*\n`,
		`[Title](${HREF}#Next%20steps) [**a [[b]]**](${HREF}) \\*x\\*\n`,
		"[[Foo]]\\(bar) \\*x\\*\n",
	])("is written from nothing but the document as it was: %s", (source) => {
		expect(again(source).trimEnd()).toBe(source.trimEnd());
	});
	it("keeps its source when text beside it is edited", () => {
		for (const source of [
			"one [[Foo|b]] two\n",
			"- one [[Foo]]two\n",
			"| one [[Foo|b]] |\n|---|\n",
			"# one [[ Foo ]]\n",
			`one [T](${HREF}#a%20b) two\n`,
		]) {
			expect(edit(source, (tr) => tr.insertText("*x* ", find(tr.doc, "one")))).toBe(source.replace("one", "\\*x\\* one"));
			expect(edit(source, (tr) => tr.insertText("q", find(tr.doc, "one") + 1))).toBe(source.replace("one", "oqne"));
		}
		expect(edit("a [[Foo]]\n", (tr) => tr.insertText("- ", 1))).toBe("\\- a [[Foo]]\n");
	});
	it("is not taken for a web link when its name is defined", () => {
		const source = "x [[Foo]] y\n\n[Foo]: https://example.com\n";
		const { doc } = RichDocument.parse(source);
		expect(doc.rangeHasMark(0, doc.content.size, schema.marks.link)).toBe(false);
		expect(edit(source, (tr) => tr.insertText("*z* ", 1))).toBe(`\\*z\\* ${source}`);
		// The document is parsed in part, with the definition in front.
		expect(edit(source, (tr) => insertWikilink(tr, 1, 1, { target: "Foo" }))).toBe(`[[Foo]]${source}`);
	});
	it("stays in one table cell, and gets a backslash when the cell is written", () => {
		const source = "| [[Note|alias]] | b |\n| --- | --- |\n| c | [[Note\\|alias]] |\n";
		const { doc } = RichDocument.parse(source);
		expect(doc.child(0).toString()).toBe(
			'table(table_row(table_header(wikilink), table_header("b")), table_row(table_cell("c"), table_cell(wikilink)))',
		);
		expect(edit(source, (tr) => tr.insertText("x", find(tr.doc, "b")))).toBe(source.replace(" b ", " xb "));
		expect(again(source)).toBe(source.replace("Note|", "Note\\|").trimEnd());
		expect(edit("| a |\n| --- |\n", (tr) => insertWikilink(tr, 3, 4, { target: "N", alias: "b" }))).toBe("| [[N\\|b]] |\n| --- |\n");
	});
	it("leaves other pipes to the table", () => {
		const cells = (row: string) =>
			RichDocument.parse(`| a | b | c |\n|---|---|---|\n${row}\n`)
				.doc.child(0)
				.child(1)
				.content.content.map((cell) => cell.textContent);
		expect(cells("| [[a | b]] | c |")).toEqual(["[[a | b]]", "c", ""]);
		expect(cells("| [[a | b | c |")).toEqual(["[[a", "b", "c"]);
		expect(cells("| \\[[a | b]] | c |")).toEqual(["[[a", "b]]", "c"]);
		expect(cells("| ![[a | b]] | c |")).toEqual(["![[a", "b]]", "c"]);
		expect(cells("| [[a|b]](u) | c | d |")).toEqual(["[[a", "b]](u)", "c", "d"]);
	});
	it("is copied and pasted as itself", () => {
		const { doc } = RichDocument.parse("\\*x\\* [[Foo|b]] and\n\n- [[Bar]]\n");
		// What the view puts on the clipboard as text.
		const copied = toMarkdown(schema.nodes.doc.create(null, schema.nodes.paragraph.create(null, doc.child(0).slice(4).content)));
		expect(copied).toBe("[[Foo|b]] and");
		expect(toMarkdown(doc)).toBe("\\*x\\* [[Foo|b]] and\n\n- [[Bar]]");
		const rule = schema.nodes.wikilink.spec.parseDOM?.[0];
		const read = (raw: string) => rule?.getAttrs?.({ getAttribute: () => raw } as unknown as HTMLElement & string);
		expect(schema.nodes.wikilink.spec.toDOM?.(wikilinkNode("[[Foo|b]]"))).toEqual(["span", { "data-wikilink": "[[Foo|b]]" }, "[[Foo|b]]"]);
		expect(read("[[Foo|b]]")).toEqual({ target: "Foo", heading: null, alias: "b", raw: "[[Foo|b]]" });
		expect(read("<b>")).toBe(false);
	});
});

describe("text that reads like a wikilink", () => {
	/** No edit of text makes a link, in the rich view, in the source, or for the index. */
	const staysText = (source: string, change: Parameters<typeof edit>[1]) => {
		const written = edit(source, change);
		expect(extractDocumentLinks(written), written).toEqual([]);
		expect(richLinks(written), written).toEqual([]);
		return written;
	};
	it("stays text when it was escaped where it was copied", () => {
		// As the view reads plain text from the clipboard.
		const copied = RichDocument.parse("\\[\\[Foo\\]\\]\n").doc.child(0).content;
		expect(staysText("a b\n", (tr) => tr.insert(2, copied))).toBe("a\\[\\[Foo\\]\\] b\n");
		expect(staysText("\\*x\\* b\n", (tr) => tr.insert(5, copied))).toBe("\\*x\\* \\[\\[Foo\\]\\]b\n");
		expect(staysText("| a |\n|---|\n", (tr) => tr.insert(4, copied))).toBe("| a\\[\\[Foo\\]\\] |\n|---|\n");
		expect(staysText("a\n", (tr) => tr.insert(3, schema.nodes.paragraph.create(null, copied)))).toBe("a\n\n\\[\\[Foo\\]\\]\n");
		expect(staysText("a\n\n[Foo]: https://e.com\n", (tr) => tr.insert(1, copied))).toBe("\\[\\[Foo\\]\\]a\n\n[Foo]: https://e.com\n");
	});
	it("stays text when it is typed, at once or letter by letter", () => {
		expect(staysText("a\n", (tr) => tr.insertText("*x* [[Foo|b]] ", 1))).toBe("\\*x\\* \\[\\[Foo\\|b\\]\\] a\n");
		let rich = RichDocument.parse("a\n");
		for (const [index, letter] of [..."[[Foo]]"].entries()) {
			const written = writeEdit(rich, EditorState.create({ doc: rich.doc }).tr.insertText(letter, 1 + index).doc)!;
			expect(written.exact).toBe(true);
			rich = written.next;
		}
		expect(rich.doc.textContent).toBe("[[Foo]]a");
		expect(extractDocumentLinks(rich.source)).toEqual([]);
	});
	it("stays text through edits beside it and when it is written again", () => {
		const source = "\\[\\[Foo\\]\\] b\n";
		expect(staysText(source, (tr) => tr.insertText("*x* ", find(tr.doc, "b")))).toBe("\\[\\[Foo\\]\\] \\*x\\* b\n");
		expect(staysText(source, (tr) => tr.insertText("o", find(tr.doc, "Foo") + 1))).toBe(source.replace("Foo", "Fooo"));
		expect(again(source)).toBe(source.trimEnd());
		expect(edit("`a`\n", (tr) => tr.insertText("[[Foo]]", 1))).toBe("`[[Foo]]a`\n");
	});
	it("stays apart from a link of the same name", () => {
		const source = edit("[[Foo]] b\n", (tr) => tr.insertText("[[Foo]]", find(tr.doc, "b")));
		expect(extractDocumentLinks(source)).toHaveLength(1);
		expect(RichDocument.parse(source).doc.child(0).toString()).toBe('paragraph(wikilink, " [[Foo]]b")');
	});
});

describe("two links next to each other", () => {
	const definitions = {
		none: "",
		first: "\n[A]: https://example.com\n",
		second: "\n[B]: https://example.com\n",
		both: "\n[A]: https://example.com\n\n[B]: https://example.com\n",
	};
	const cases = Object.entries(definitions).flatMap(([name, text]) => (["A", "B"] as const).map((resolved) => ({ name, text, resolved })));
	it.each(cases)("resolving $resolved keeps the other one, with definitions: $name", ({ text, resolved }) => {
		const link = `[${resolved}](${HREF})`;
		const written = edit(`[[A]][[B]]\n${text}`, (tr) => resolveWikilink(tr, find(tr.doc, `[[${resolved}]]`), { id: ID, title: resolved }));
		expect(written).toBe(`${resolved === "A" ? `${link}[[B]]` : `[[A]]${link}`}\n${text}`);
		const expected = resolved === "A" ? [{ to: ID, alias: "A" }, { to: "[[B]]" }] : [{ to: "[[A]]" }, { to: ID, alias: "B" }];
		expect(richLinks(written)).toEqual(expected);
		// Written again from nothing but the document, and edited once more, it says the same.
		expect(richLinks(again(written))).toEqual(expected);
		expect(edit(written, (tr) => tr.insertText("*x* ", 1))).toBe(`\\*x\\* ${written}`);
	});
	it("can both be resolved, in any order, block, and spelling", () => {
		const blocks = [
			(links: string) => `${links}\n`,
			(links: string) => `- a **${links}** b\n`,
			(links: string) => `# ${links}\n`,
			(links: string) => `| ${links} | b |\n|---|---|\n| ${links} | c |\n`,
		];
		const titles = ["A", "B", "[[Bar]]", "x] [y", "a|b", "(z)", "*n* `c`"];
		for (const block of blocks) {
			for (const text of Object.values(definitions)) {
				for (const order of [
					["[[A]]", "[[B]]"],
					["[[B]]", "[[A]]"],
				]) {
					for (const title of titles) {
						let source = block("[[A]][[B]]") + text;
						const { length } = extractDocumentLinks(source);
						for (const raw of order) {
							source = edit(source, (tr) =>
								resolveWikilink(tr, find(tr.doc, raw), { id: ID, title, heading: raw === "[[A]]" ? "a" : "b" }),
							);
							const links = richLinks(source);
							expect(links, source).toHaveLength(length);
							expect(
								links.filter(({ to }) => to === ID).every(({ alias }) => alias === title),
								source,
							).toBe(true);
							expect(richLinks(again(source)), source).toEqual(links);
						}
						expect(richLinks(source).slice(0, 2), source).toEqual([
							{ to: ID, heading: "a", alias: title },
							{ to: ID, heading: "b", alias: title },
						]);
					}
				}
			}
		}
	});
	it("stay two when the space between them goes", () => {
		const join = (source: string) => edit(source, (tr) => tr.delete(find(tr.doc, " "), find(tr.doc, " ") + 1));
		expect(join("[[A]] [[B]]\n")).toBe("[[A]][[B]]\n");
		expect(join(`[[A]] [B](${HREF})\n`)).toBe(`[[A]][B](${HREF})\n`);
		expect(join("[[A]] [B]\n\n[B]: /u\n")).toBe("[[A]][B][B]\n\n[B]: /u\n");
	});
});

describe("links made by the editor", () => {
	it("turn a wikilink into a link by id in its place", () => {
		const resolve = (source: string, raw: string, heading?: string) =>
			edit(source, (tr) => resolveWikilink(tr, find(tr.doc, raw), { id: ID, title: "New *one*", heading }));
		expect(resolve("\\*x\\* [[Foo]] y\n", "[[Foo]]")).toBe(`\\*x\\* [New \\*one\\*](${HREF}) y\n`);
		expect(resolve("- **[[Foo#Part one|name]]**\n", "[[Foo#Part one|name]]")).toBe(`- **[name](${HREF}#Part%20one)**\n`);
		expect(resolve("[[Foo#a]]\n", "[[Foo#a]]", "b")).toBe(`[New \\*one\\*](${HREF}#b)\n`);
		expect(resolve("| [[Foo\\|n]] | b |\n|---|---|\n", "[[Foo\\|n]]")).toBe(`| [n](${HREF}) | b |\n|---|---|\n`);
		const { tr } = EditorState.create({ doc: RichDocument.parse("a [[b]]\n").doc });
		for (const pos of [-1, 0, 1, 99]) expect(resolveWikilink(tr, pos, { id: ID, title: "x" })).toBeUndefined();
	});
	it("keep a title that reads like a wikilink as the text of the link", () => {
		const written = edit("x [[Foo]] y\n", (tr) => resolveWikilink(tr, find(tr.doc, "[[Foo]]"), { id: ID, title: "[[Bar]]" }));
		expect(written).toBe(`x [\\[\\[Bar\\]\\]](${HREF}) y\n`);
		expect(richLinks(written)).toEqual([{ to: ID, alias: "[[Bar]]" }]);
		expect(richLinks(again(written))).toEqual([{ to: ID, alias: "[[Bar]]" }]);
		expect(edit("a\n", (tr) => insertDocumentLink(tr, 1, 1, { id: ID, title: "[[Bar]]" }))).toBe(`[\\[\\[Bar\\]\\]](${HREF})a\n`);
	});
	it("take the place of what was typed for the menu", () => {
		const type = (source: string, run: (tr: EditorState["tr"], from: number, to: number) => EditorState["tr"] | undefined) =>
			edit(source, (tr) => run(tr, find(tr.doc, "[[Fo"), find(tr.doc, "[[Fo") + 4));
		expect(type("\\*x\\* [[Fo y\n", (tr, from, to) => insertDocumentLink(tr, from, to, { id: ID, title: "Foo" }))).toBe(
			`\\*x\\* [Foo](${HREF}) y\n`,
		);
		expect(type("\\*x\\* [[Fo y\n", (tr, from, to) => insertWikilink(tr, from, to, { target: "Foo", heading: "H" }))).toBe(
			"\\*x\\* [[Foo#H]] y\n",
		);
		expect(type("**a [[Fo b**\n", (tr, from, to) => insertWikilink(tr, from, to, { target: "Foo" }))).toBe("**a [[Foo]] b**\n");
		expect(edit("a(b)!\n", (tr) => insertWikilink(tr, 2, 2, { target: "F" }))).toBe("a[[F]]\\(b)!\n");
		expect(edit("a! b\n", (tr) => insertWikilink(tr, 3, 3, { target: "F" }))).toBe("a\\![[F]] b\n");
	});
	it("are not put into code, or made from a title that has no such form", () => {
		const { tr } = EditorState.create({ doc: RichDocument.parse("```\na\n```\n\nb\n").doc });
		expect(insertWikilink(tr, 1, 1, { target: "F" })).toBeUndefined();
		expect(insertDocumentLink(tr, 1, 1, { id: ID, title: "F" })).toBeUndefined();
		expect(insertWikilink(tr, 4, 4, { target: "a]b" })).toBeUndefined();
		expect(tr.docChanged).toBe(false);
	});
	it("have the id on their element", () => {
		const toDOM = schema.marks.link.spec.toDOM!;
		expect(toDOM(documentLinkMark(ID, "h"), true)).toMatchObject(["a", { href: `${HREF}#h`, "data-document": ID }, 0]);
		expect(toDOM(schema.marks.link.create({ href: "https://e.com" }), true)).not.toHaveProperty("1.data-document");
	});
});

it("random edits never escape a link that they leave, never join it to other text, and never make one", () => {
	const sources = [
		`\\*x\\* [[Foo]] some **words [[Bar|b]]** and [T](${HREF}#h) end\n\n[Foo]: https://example.com\n`,
		"- one [[Foo]] two\n- [ ] [[Bar|b]](\\*\n\n> [[Foo]] a\n> [[Bar|b]]\n",
		"| a [[Foo]] | [[Bar|b]] |\n| --- | --- |\n| [[Bar\\|b]] x | c |\n\n[[Foo]]\n",
	];
	let edits = 0;
	for (const [index, source] of sources.entries()) {
		for (let run = 0; run < 150; run++) {
			const rng = random(index * 1_000 + run);
			let rich = RichDocument.parse(source);
			for (let step = 0; step < 4; step++) {
				let made: ReturnType<typeof randomEdit>;
				try {
					made = randomEdit(rich.doc, rng);
				} catch (error) {
					// ProseMirror offers to join a quote to a list and then cannot.
					if (error instanceof Error && error.name === "TransformError") continue;
					throw error;
				}
				const written = made?.tr.docChanged ? writeEdit(rich, made.tr.doc) : undefined;
				if (!made || !written) continue;
				edits++;
				const count = (doc: Node) => {
					let links = 0;
					doc.descendants((node) => void (links += node.type === schema.nodes.wikilink ? 1 : 0));
					return links;
				};
				const label = `${index} run ${run} step ${step} ${made.name}: ${JSON.stringify(rich.source)} -> ${JSON.stringify(written.next.source)}`;
				expect(count(written.next.doc), label).toBe(count(made.tr.doc));
				expect(richLinks(written.next.source), label).toEqual(extractDocumentLinks(written.next.source).map(targetOf));
				expect(written.next.source, label).not.toMatch(/\\\[\\\[(?:Foo|Bar)/);
				rich = written.next;
			}
		}
	}
	expect(edits).toBeGreaterThan(1_000);
});
