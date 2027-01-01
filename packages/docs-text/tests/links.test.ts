import { describe, expect, it } from "vitest";
import {
	type DocumentLink,
	documentHref,
	extractDocumentLinks,
	extractDocumentReferences,
	extractDocumentTags,
	formatDocumentLink,
	formatWikilink,
	hashExtractedLinks,
	MAX_LINK_HEADING_CHARS,
	MAX_SNIPPET_CHARS,
	parseDocumentHref,
	parseWikilink,
} from "../src/index.ts";
import { RichDocument } from "../src/rich/index.ts";
import { corpus } from "./support/corpus.ts";
import { richLinks, targetOf } from "./support/links.ts";

const ID = "doc_AbCdEfGhIjKlMnOpQrStUv";
const HREF = `doc:cloud:${ID}`;
const targets = (source: string) => {
	const links = extractDocumentLinks(source);
	for (const { from, to, raw } of links) expect(source.slice(from, to)).toBe(raw);
	return links.map(targetOf);
};

describe("links to documents", () => {
	it("reads a link by id, with and without a heading", () => {
		expect(extractDocumentLinks(`See [Road map](${HREF}) now.`)).toEqual([
			{
				kind: "resolved",
				targetDocId: ID,
				alias: "Road map",
				raw: `[Road map](${HREF})`,
				from: 4,
				to: 4 + `[Road map](${HREF})`.length,
				snippet: "See Road map now.",
			},
		]);
		expect(targets(`[A](${HREF}#Next%20steps) [B](<${HREF}#Next steps> "T") <${HREF}>`)).toEqual([
			{ to: ID, heading: "Next steps", alias: "A" },
			{ to: ID, heading: "Next steps", alias: "B" },
			{ to: ID },
		]);
		expect(targets(`[**Bold** \`x\` 中文](${HREF}) and [ref] and [text][ref]\n\n[ref]: ${HREF}#h`)).toEqual([
			{ to: ID, alias: "Bold x 中文" },
			{ to: ID, heading: "h", alias: "ref" },
			{ to: ID, heading: "h", alias: "text" },
		]);
	});
	it("takes nothing else for an id", () => {
		for (const href of ["doc:cloud:", "doc:cloud:doc_short", `${HREF}x`, `${HREF}?a`, `doc:local:n1:${ID}`, `https://e.com/${HREF}`, ID]) {
			expect(targets(`[a](${href})`), href).toEqual([]);
		}
	});
	it("reads a link by title, with a heading and an alias", () => {
		expect(extractDocumentLinks("a [[ Future Idea ]] b")).toEqual([
			{ kind: "unresolved", targetTitle: "Future Idea", raw: "[[ Future Idea ]]", from: 2, to: 19, snippet: "a [[ Future Idea ]] b" },
		]);
		expect(targets("[[T|A]] [[T#H]] [[T#H|A]] [[T#H#I|a|b]] [[T|]] [[T#]] [[笔记#标题|别名]]")).toEqual([
			{ to: "[[T]]", alias: "A" },
			{ to: "[[T]]", heading: "H" },
			{ to: "[[T]]", heading: "H", alias: "A" },
			{ to: "[[T]]", heading: "H#I", alias: "a|b" },
			{ to: "[[T]]" },
			{ to: "[[T]]" },
			{ to: "[[笔记]]", heading: "标题", alias: "别名" },
		]);
	});
	it("reads a pipe in a table with and without its backslash", () => {
		const source = "| a | b |\n| --- | --- |\n| [[Note\\|Alias]] | [[Note|Alias]] |\n";
		expect(targets(source)).toEqual([
			{ to: "[[Note]]", alias: "Alias" },
			{ to: "[[Note]]", alias: "Alias" },
		]);
		expect(targets("[[Note\\|Alias]]")).toEqual([{ to: "[[Note]]", alias: "Alias" }]);
	});
	it("counts offsets in UTF-16 units, behind any line ending", () => {
		expect(extractDocumentLinks("🙂 é\r\n\r\n> x\r\n> 🙂 [[A]]\r\n").map(({ from, to }) => [from, to])).toEqual([[18, 23]]);
	});
	it("finds a link in every kind of block and inside of marks", () => {
		const source =
			"# [[a]]\n\n[[b]]\n===\n\n> - 1. [[c]]\n\n- [ ] **[[d]]**\n\n    [[e]]\n\n[^1]: [[f]]\n\n<b>[[g]]</b> [web [[h]]](http://x.y)\n";
		expect(targets(source).map(({ to }) => to)).toEqual(["[[a]]", "[[b]]", "[[c]]", "[[d]]", "[[e]]", "[[f]]", "[[g]]", "[[h]]"]);
	});
	it.each([
		["front matter", "---\nrelated: '[[Foo]]'\n---\n"],
		["fenced code", "```md\n[[Foo]]\n```"],
		["fenced code with tildes and backticks in it", "~~~\n```\n[[Foo]]\n```\n~~~"],
		["a fence that nothing closes", "```\n[[Foo]]\n\n[[Foo]]"],
		["a fence in a list and a quote", "- a\n\n  ```\n  [[Foo]]\n  ```\n\n> ```\n> [[Foo]]\n> ```"],
		["indented code", "a\n\n    [[Foo]]\n\n\t[[Foo]]"],
		["code in a line", "`[[Foo]]` and `` ` [[Foo]] ``"],
		["code over two lines", "`a\n[[Foo]]`"],
		["escaped brackets", "\\[\\[Foo\\]\\] \\[[Foo]] [[Foo\\]\\] [\\[Foo]]"],
		["no target", "[[]] [[   ]] [[|a]] [[#h]] [[ #h|a]]"],
		["brackets over two lines", "[[Foo\nBar]]"],
		["a footnote in brackets", "[[^1]]"],
		["a web link with brackets in its text", "[[1]](https://e.com) [[1]][r]\n\n[r]: https://e.com"],
		["a picture", "![[Foo]] ![a [[Foo]]](x.png)"],
		["HTML", "<!-- [[Foo]] -->\n\n<div>\n[[Foo]]\n</div>\n\nx <a title='[[Foo]]'>"],
		["math", "$x[[i]]$ and\n\n$$\nx[[i]]\n$$"],
		["a web address", "https://e.com/[[Foo]]"],
		["a definition", `[Foo]: https://e.com "[[Foo]]"\n\n[bar]: ${HREF}`],
	])("finds none in %s", (_name, source) => {
		expect(targets(source)).toEqual([]);
	});
});

describe("front matter that begins with an empty line or a comment", () => {
	const properties = 'tags: [one, "two, three"]\nrelated: "[[Hidden]]"\nlist:\n  - "[[Hidden]]"\n- "[[Hidden]]"\n';
	it.each([
		["an empty line", "\n"],
		["empty lines with spaces", "  \n\n"],
		["a comment", "# Properties [[Hidden]] #no\n"],
		["both", "\n# Properties\n\n  # more\n"],
	])("holds tags and no links, after %s", (_name, lead) => {
		for (const ending of ["\n", "\r\n"]) {
			const source = `---\n${lead}${properties}---\n\n[[Shown]] #four\n`.replaceAll("\n", ending);
			const { links, tags } = extractDocumentReferences(source);
			expect(links.map(targetOf)).toEqual([{ to: "[[Shown]]" }]);
			expect(tags).toEqual(["one", "two, three", "four"]);
			const rich = RichDocument.parse(source);
			expect(rich.doc.child(0).attrs.kind).toBe("front-matter");
			expect(richLinks(source)).toEqual([{ to: "[[Shown]]" }]);
		}
	});
	it("is not a rule with a heading and text below it", () => {
		for (const source of [
			"---\n\n# [[A]]\n\nNote: b\n\nText.\n\n---\n",
			"---\n# [[A]]\n---\n",
			"---\n\n[[A]]\n\n---\n",
			"\n---\na: '[[A]]'\n---\n",
		]) {
			expect(targets(source), source).toEqual([{ to: "[[A]]" }]);
			expect(richLinks(source), source).toEqual([{ to: "[[A]]" }]);
		}
	});
	it("is found when its last line is written far below its first", () => {
		const source = `---\n\na: b\n\n${"c: d\n\n".repeat(20)}`;
		const next = RichDocument.parse(source).update({ from: source.length, to: source.length, insert: "---\n" });
		expect(next.doc.eq(RichDocument.parse(next.source).doc)).toBe(true);
		expect(next.doc.child(0).attrs.kind).toBe("front-matter");
	});
	it("is told apart in linear time", () => {
		const start = performance.now();
		for (const line of ["a: b: c: d\n", "# x\n", "  \n", "]: a: \n", "- : \n"])
			extractDocumentLinks(`---\n\na: b\n${line.repeat(20_000)}x\n---`);
		expect(performance.now() - start).toBeLessThan(5_000);
	});
});

describe("snippets", () => {
	it("show the line of the link, without markers and addresses", () => {
		const snippets = (source: string) => extractDocumentLinks(source).map(({ snippet }) => snippet);
		expect(snippets(`one\n- **two** [L](${HREF}) and [web](http://x.y)  \`c\`\nthree`)).toEqual(["two L and web c"]);
		expect(snippets("## About [[A]]")).toEqual(["About [[A]]"]);
		expect(snippets("|a|b|\n|-|-|\n| x | [[A\\|B]] |")).toEqual(["x | [[A|B]]"]);
		expect(snippets(`[a\nb](${HREF}) c`)).toEqual(["a b c"]);
	});
	it("are one line of at most 160 characters around the link", () => {
		const word = "中文🙂 words ";
		for (const [before, after] of [
			[60, 60],
			[0, 60],
			[60, 0],
			[3, 60],
			[60, 3],
		]) {
			const source = `${word.repeat(before!)}[[Target]]${word.repeat(after!)}`;
			const { snippet } = extractDocumentLinks(source)[0]!;
			expect(snippet.length).toBeLessThanOrEqual(MAX_SNIPPET_CHARS);
			expect(snippet.length).toBeGreaterThan(MAX_SNIPPET_CHARS - 10);
			expect(snippet).toContain("[[Target]]");
			expect(snippet).not.toMatch(/[\n\r]/);
			expect(() => encodeURIComponent(snippet)).not.toThrow();
		}
		expect(extractDocumentLinks(`[[${"x".repeat(900)}]]`)[0]!.snippet).toHaveLength(MAX_SNIPPET_CHARS);
	});
});

describe("tags", () => {
	it("are read from front matter in every form", () => {
		const tags = (yaml: string) => extractDocumentTags(`---\n${yaml}\n---\n`);
		expect(tags("title: x\ntags: [Alpha, 'b c', \"#d\"]")).toEqual(["alpha", "b c", "d"]);
		expect(tags("tags: [a,\n  b]\nx: y")).toEqual(["a", "b"]);
		expect(tags("tags:\n  - Alpha # why\n  - research/Graphs\n\n  - 知识/图谱\nother:\n  - no")).toEqual([
			"alpha",
			"research/graphs",
			"知识/图谱",
		]);
		expect(tags("tags:\n- a\n- b")).toEqual(["a", "b"]);
		expect(tags("tags: a, b")).toEqual(["a", "b"]);
		expect(tags("tags: a b # c")).toEqual(["a", "b"]);
		expect(tags("tags:\ntitle: '#x'")).toEqual([]);
	});
	it("keep what is in quotes together", () => {
		const tags = (yaml: string) => extractDocumentTags(`---\n${yaml}\n---\n`);
		expect(tags('tags: ["a, b", "c"]')).toEqual(["a, b", "c"]);
		expect(tags("tags: [x, 'a, b' , \"c ] # d\", 'it''s', \"say \\\"hi, you\\\"\", y]")).toEqual([
			"x",
			"a, b",
			"c ] # d",
			"it's",
			'say "hi, you"',
			"y",
		]);
		expect(tags('tags: "a, b"')).toEqual(["a, b"]);
		expect(tags("tags:\n  - \"a, b\" # why\n  - c, d\n  -\n  - 'e: f'\ntitle: g")).toEqual(["a, b", "c, d", "e: f"]);
		expect(tags('tags: # why\n  [a,\n  # not this\n  "b, c"]\ntitle: g')).toEqual(["a", "b, c"]);
		expect(tags("tags: [a, b\ntitle: g")).toEqual(["a", "b"]);
	});
	it("are read from the text, each once, in lower case", () => {
		expect(
			extractDocumentTags("---\ntags: [One]\n---\n\n#two and (#Three), #one\n\n- #research/Graphs/ #知识/图谱。#v2-beta_x #🚀\n"),
		).toEqual(["one", "two", "three", "research/graphs", "知识/图谱", "v2-beta_x", "🚀"]);
		expect(extractDocumentTags("| #a | b |\n|---|---|\n| c | **#d** |")).toEqual(["a", "d"]);
	});
	it.each([
		["headings", "# Title\n\n## More\n\n#"],
		["web addresses", "https://e.com/#anchor https://e.com/a#anchor www.e.com/#b <http://x.y/#c>"],
		["colors", "#fff #FFF8 #181816 #ff00aa80"],
		["numbers", "#12 #2024"],
		["code", "`#a`\n\n```\n#b\n```\n\n    #c"],
		["links", `[#a](http://x.y) [[Foo #b]] [[Foo#c]] [x](${HREF}#d)`],
		["the middle of a word", "a#b C# x/#c &#35; ##d"],
		["escapes", "\\#a"],
		["HTML", "<a href=' #a'>x</a> <!-- #b -->"],
	])("are not read from %s", (_name, source) => {
		expect(extractDocumentTags(source)).toEqual([]);
	});
});

describe("the hash of links and tags", () => {
	const hash = (source: string) => {
		const { links, tags } = extractDocumentReferences(source);
		return hashExtractedLinks(links, tags);
	};
	const source = `Intro.\n\nSee [[A|b]] #t\n\n[L](${HREF}#h) #u\n`;
	it("stays when nothing that is stored changes", () => {
		expect(hash(source)).toBe("po0yyb0jhj");
		expect(hash(`More.\n\n${source}\n\nEnd.`)).toBe(hash(source));
		expect(hash(`[L](${HREF}#h) #u\n\nSee [[A|b]] #t`)).toBe(hash(source));
		expect(hash(source.replace("[[A|b]]", "[[A\\|b]]"))).toBe(hash(source));
		expect(hashExtractedLinks([])).toBe(hashExtractedLinks([], []));
	});
	it("changes with a target, a heading, an alias, a tag, a snippet, and the number of links", () => {
		const others = [
			["A|b", "B|b"],
			["A|b", "A|c"],
			["A|b", "A#h|b"],
			["#h", "#i"],
			["#u", "#v"],
			["See", "Saw"],
			["Intro.", "See [[A|b]] #t"],
			[ID, ID.replace("A", "B")],
		] as const;
		const hashes = others.map(([from, to]) => hash(source.replace(from, to)));
		expect(new Set([hash(source), ...hashes]).size).toBe(others.length + 1);
	});
});

describe("the spelling of links", () => {
	it("is read back as it was written", () => {
		for (const heading of ["Next steps", "100% (a) <b> \\ | `x` $y$ & c", "标题"]) {
			expect(documentHref(ID, heading)).toMatch(/^[^\s<>()\\|]+$/);
			expect(parseDocumentHref(documentHref(ID, heading))).toEqual({ id: ID, heading });
			expect(targets(`| ${formatDocumentLink({ id: ID, title: "a [b] *c* | `d", heading })} | x |\n|---|---|`)).toEqual([
				{ to: ID, heading, alias: "a [b] *c* | `d" },
			]);
		}
		expect(formatDocumentLink({ id: ID, title: " \n" })).toBe(`[Untitled](${HREF})`);
		expect(() => documentHref("doc_x")).toThrow("Not a document id");
		for (const link of [{ target: "A" }, { target: "A", heading: "H", alias: "b|c" }])
			expect(parseWikilink(formatWikilink(link)!)).toEqual(link);
		for (const target of ["", "a]b", "a[b", "a|b", "a#b", "a\nb", "a\\"]) expect(formatWikilink({ target }), target).toBeUndefined();
	});
});

describe("long links", () => {
	it("cuts a heading, also of a definition that many links share, and not inside a character", () => {
		const long = "x".repeat(70 * 1024);
		const source = `${"[a][ref]\n\n".repeat(2_500)}[ref]: ${HREF}#${long}\n`;
		const links = extractDocumentLinks(source);
		expect(links).toHaveLength(2_500);
		expect(links.every(({ heading }) => heading === "x".repeat(MAX_LINK_HEADING_CHARS))).toBe(true);
		expect(JSON.stringify(links).length).toBeLessThan(1_000_000);
		const pair = `${"x".repeat(MAX_LINK_HEADING_CHARS - 1)}😀`;
		for (const text of [`[[A#${pair}]]`, `[A](<${HREF}#${pair}>)`]) expect(extractDocumentLinks(text)[0]!.heading).toBe("x".repeat(MAX_LINK_HEADING_CHARS - 1));
	});
	it("gives the first links of the text, and all tags, when a limit is given", () => {
		const { links, tags } = extractDocumentReferences("[[A]] [[B]]\n\n[[C]] #one\n\n[[D]] #two", 3);
		expect(links.map(({ targetTitle }) => targetTitle)).toEqual(["A", "B", "C"]);
		expect(tags).toEqual(["one", "two"]);
	});
});

describe("speed", () => {
	/** The fastest of some runs: other work on the machine only ever adds time. */
	const fastest = (source: string) => {
		let best = Number.POSITIVE_INFINITY;
		let links: DocumentLink[] = [];
		for (let run = 0; run < 12; run++) {
			const start = performance.now();
			links = extractDocumentLinks(source);
			best = Math.min(best, performance.now() - start);
		}
		return { best, links };
	};
	it("reads 200,000 characters in less than 50 ms", () => {
		const text = corpus()
			.map(({ source }) => source)
			.join("\n\nSee [[Foo]].\n\n");
		const { best, links } = fastest(text.repeat(Math.ceil(200_000 / text.length)).slice(0, 200_000));
		expect(links.length).toBeGreaterThan(0);
		expect(best).toBeLessThan(50);
	});
	it("does not slow down on brackets that never close", () => {
		for (const part of [
			"[",
			"[[",
			"[[a ",
			"![",
			"`",
			"` `` ",
			"$a ",
			"<!--",
			"<a ",
			'<a b="',
			"[a](",
			'[a](b "',
			"[a][",
			"> ",
			"https://x.y/!",
			"!",
			"&amp;",
			"[x]\n",
			"[[a]] ",
		]) {
			const { best } = fastest(part.repeat(100_000 / part.length));
			// Quadratic work takes minutes here.
			expect(best, part).toBeLessThan(1_000);
		}
	});
});
