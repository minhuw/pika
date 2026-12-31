import { expect, it } from "vitest";
import { extractDocumentLinks } from "../src/index.ts";
import { corpus, random } from "./support/corpus.ts";
import { grammarLinks, richLinks, targetOf } from "./support/links.ts";

const HREF = "doc:cloud:doc_AbCdEfGhIjKlMnOpQrStUv";

/** The scanner and the Markdown grammar find the same links at the same places. */
function compare(source: string): number {
	const order = (links: { to: string; at: number[] }[]) => links.map((link) => JSON.stringify(link)).sort();
	const scanned = extractDocumentLinks(source).map((link) => ({ to: targetOf(link).to, at: [link.from, link.to] }));
	expect(order(scanned), JSON.stringify(source)).toEqual(order(grammarLinks(source)));
	return scanned.length;
}

it.each([
	["literal emphasis", "\\*x\\* [[Foo]]\n"],
	["a paragraph that starts with a dash", "\\- a [[Foo]]\n"],
	["a definition of the same name", "[[Foo]] [Foo] [[Foo|a]]\n\n[Foo]: https://example.com\n"],
	["a definition of the brackets", "[[Foo]]\n\n[Foo]: https://example.com\n\n> [[Foo]]\n"],
	["table cells", "| [[Note|alias]] | b |\n| --- | --- |\n| [[Note\\|alias]] | [[N#h|a]] c |\n"],
	["a link by id", `[Title](${HREF}) [Title](${HREF}#Next%20steps) **[a [[b]] c](${HREF})**\n`],
	["a reference by id", `[Title][t] [t]\n\n[t]: ${HREF}\n`],
	["neighbours", `[[a]][[b]][c](${HREF})[[d]]\n`],
	["a link behind a wikilink", `[[a]][b](${HREF}) [[a]][b][r] [[a]][b [c] d](${HREF}) | [[a]][b\\]](${HREF})\n\n[b]: /u\n\n[r]: ${HREF}\n`],
	["brackets of web links", "[[1]](https://e.com) [[1]][r] [[[x]]](https://e.com)\n\n[r]: /u\n"],
	["code, math, and HTML", "`[[a]]` $[[b]]$ <i title='[[c]]'> [[d]]\n\n<div>[[e]]</div>\n"],
	["front matter", "---\na: '[[x]]'\n---\n\n[[y]]\n"],
	["lists, quotes, and tasks", "- [ ] [[a]]\n  > [[b]]\n\n1. x\n   [[c]]\n"],
])("the rich view and the scanner find the same links: %s", (_name, source) => {
	expect(compare(source)).toBeGreaterThan(0);
	expect(richLinks(source)).toEqual(extractDocumentLinks(source).map(targetOf));
});

it("the scanner also finds the links of footnotes, which the rich view shows as their source", () => {
	const source = "a[^1]\n\n[^1]: See [[Foo]]\n";
	expect(compare(source)).toBe(1);
	expect(richLinks(source)).toEqual([]);
});

it("the grammar and the scanner agree on real files with links put between their words", () => {
	let links = 0;
	for (const { path, source } of corpus().filter((file) => file.source.length < 40_000)) {
		const rng = random(path.length);
		const linked = source.replace(/ (?=\S)/g, (space) =>
			rng.int(12) === 0 ? rng.pick([" [[Foo]] ", " [[Foo|b]] ", ` [T](${HREF}) `]) : space,
		);
		links += compare(linked);
	}
	expect(links).toBeGreaterThan(2_000);
});

/**
 * Not only what people write. One difference is known: the grammar does not begin a list with another number than 1 right
 * behind indented code. It is so rare that these seeds do not hit it.
 */
it("the grammar and the scanner agree on random pieces of syntax", () => {
	const pieces = [
		"[[Foo]]",
		"[[Foo|b]]",
		"[[Foo\\|b]]",
		"[[A#H|c]]",
		"[[1]](u)",
		"[[",
		"]]",
		"[",
		"]",
		"(",
		")",
		`[T](${HREF})`,
		`[T](${HREF}#h)`,
		`(${HREF})`,
	];
	pieces.push(
		`<${HREF}>`,
		"`",
		"``",
		"```",
		"~~~",
		"$",
		"$$",
		"\\",
		"!",
		"![",
		"*",
		"_",
		"**",
		"|",
		"|",
		"\n",
		"\n",
		"\n",
		"\n\n",
		"\n\n",
		"> ",
		"- ",
		"1. ",
		"2. ",
	);
	pieces.push(
		"    ",
		"  ",
		"\t",
		" ",
		" ",
		"a",
		"b c",
		"# ",
		"---",
		"===",
		"|-|-|",
		"|---|",
		"-|-",
		"<b>",
		"</b>",
		"<div>",
		"</div>",
		"<!--",
		"-->",
		"<pre>",
		"</pre>",
	);
	pieces.push(
		"[r]",
		`[r]: ${HREF}`,
		"[r]: /u",
		"[Foo]: http://e.com",
		"[^1]",
		"[^1]: ",
		"https://x.y/",
		"www.a.b",
		'"',
		"'",
		"x@y.z",
		"。",
		"5",
		"#",
		"* * *",
		"&amp;",
		"~~",
	);
	let links = 0;
	for (let seed = 0; seed < 12_000; seed++) {
		const rng = random(seed);
		links += compare(Array.from({ length: 2 + rng.int(16) }, () => rng.pick(pieces)).join(""));
	}
	expect(links).toBeGreaterThan(5_000);
});
