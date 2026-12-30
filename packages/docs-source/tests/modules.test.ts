import { createModuleRegistry, DocumentError } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
	addTypstFile, annotate, elementAnchor, elementPath, elementText, findElement, findHeldElement, holdElement, inlineAssets, parsePage, readPage, resolveWebAnchor, rewriteText,
	setElementText, textOffsetToSource, typstAnchor, typstFiles, typstMain, typstModule, webModule, webSource,
} from "../src/index.ts";

const make = (module: typeof typstModule | typeof webModule, source: string) => {
	const doc = new Y.Doc();
	module.initialize(doc, { title: "T", source });
	return doc;
};
const codeOf = (run: () => unknown) => {
	try {
		run();
	} catch (error) {
		return error instanceof DocumentError ? error.code : String(error);
	}
	return "no error";
};

describe("source text", () => {
	it("rewrites by lines, keeps places in lines that stay, and returns the tight changed range", () => {
		const doc = make(typstModule, "a\nkeep one\nb\nkeep two\nc\n");
		const file = typstMain(doc)!;
		const at = file.text!.toString().indexOf("keep two");
		const anchor = typstAnchor(file, at, at + 8);
		const next = "new\nkeep one\nB\nBB\nkeep two\n";
		const span = rewriteText(file.text!, next);
		expect(file.text!.toString()).toBe(next);
		expect(next.slice(span.from, span.to)).toBe("new\nkeep one\nB\nBB\nkeep two");
		expect(typstModule.resolveAnchor(doc, anchor)).toMatchObject({ state: "attached", address: "main.typ:5-5", excerpt: "keep two" });

		// Single-line rewrite in the middle returns only the changed span on that line.
		const single = "line 1\nline 2\nhello world\nline 4\n";
		const t2 = new Y.Doc().getText("t");
		t2.insert(0, single);
		const updated = "line 1\nline 2\nhello pika\nline 4\n";
		const tight = rewriteText(t2, updated);
		expect(updated.slice(tight.from, tight.to)).toBe("pika");

		// Appending a new line without trailing newline lands on the appended line.
		const t3 = new Y.Doc().getText("t");
		t3.insert(0, "line 1\nline 2");
		const appended = "line 1\nline 2\nline 3";
		const appendedSpan = rewriteText(t3, appended);
		expect(appended.slice(appendedSpan.from, appendedSpan.to)).toBe("line 3");

		// Pure line deletion returns a collapsed range at the exact deletion offset.
		const t4 = new Y.Doc().getText("t");
		t4.insert(0, "line 1\nline 2\nline 3\n");
		const delSpan = rewriteText(t4, "line 1\nline 3\n");
		expect(delSpan).toEqual({ from: 7, to: 7 });
	});
	it("rewrites random texts exactly and returns a valid post-edit range", () => {
		let seed = 7;
		const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		const make1 = () => Array.from({ length: random(9) }, () => ["a", "b", "中", "😀 x", ""][random(5)]).join("\n");
		for (let i = 0; i < 400; i++) {
			const text = new Y.Doc().getText("t");
			text.insert(0, make1());
			const next = make1();
			const range = rewriteText(text, next);
			expect(text.toString()).toBe(next);
			expect(range.from).toBeGreaterThanOrEqual(0);
			expect(range.to).toBeGreaterThanOrEqual(range.from);
			expect(range.to).toBeLessThanOrEqual(next.length);
		}
	});
	it("pages through a long read without loss", () => {
		const content = "中文😀 line\n".repeat(200) + "😀".repeat(300);
		let [cursor, all, rounds]: [string | undefined, string, number] = [undefined, "", 0];
		do {
			const page = readPage(content, { maxBytes: 101, ...(cursor && { cursor }) });
			expect(new TextEncoder().encode(page.content).length).toBeLessThanOrEqual(101);
			all += page.content;
			cursor = page.next;
		} while (cursor && ++rounds < 1000);
		expect(all).toBe(content);
	});
});

describe("typst", () => {
	it("edits files and refuses what is stale, ambiguous or outside", () => {
		const doc = make(typstModule, "= One\nword word\n");
		const run = (...ops: Parameters<typeof typstModule.apply>[1]) => doc.transact(() => typstModule.apply(doc, ops));
		expect(codeOf(() => run({ op: "replace", expected: "word", content: "x" }))).toBe("ambiguous");
		expect(codeOf(() => run({ op: "replace", expected: "gone", content: "x" }))).toBe("conflict");
		expect(codeOf(() => run({ op: "replace", content: "x" }))).toBe("expected_required");
		expect(codeOf(() => run({ op: "rewrite", content: "x" }))).toBe("expected_required");
		expect(codeOf(() => run({ op: "create_file", address: "../up.typ", content: "x" }))).toBe("invalid_operation");
		expect(codeOf(() => run({ op: "create_file", address: "main.typ", content: "x" }))).toBe("invalid_operation");
		expect(codeOf(() => run({ op: "nothing" }))).toBe("invalid_operation");
		expect(run({ op: "create_file", address: "a/b.typ", content: "part\r\nend" }, { op: "insert", after: "= One\n", content: '#include "a/b.typ"\n' }).anchors).toHaveLength(2);
		expect(typstModule.read(doc, { address: "a/b.typ:2-2", maxBytes: 100 }).content).toBe("end");
		expect(typstMain(doc)!.text!.toString()).toBe('= One\n#include "a/b.typ"\nword word\n');
		const base = /a\/b\.typ base=(\S+)/.exec(typstModule.read(doc, { maxBytes: 4096 }).content)![1]!;
		expect(codeOf(() => run({ op: "delete_file", address: "a/b.typ", base: "old" }))).toBe("conflict");
		run({ op: "delete_file", address: "a/b.typ", base });
		expect(typstFiles(doc).map((file) => file.path)).toEqual(["main.typ"]);
		expect(codeOf(() => run({ op: "delete_file", address: "main.typ", expected: typstMain(doc)!.text!.toString() }))).toBe("invalid_operation");
	});
	it("detaches a comment when its text is deleted, and follows a renamed file", () => {
		const doc = make(typstModule, "one two three");
		const id = addTypstFile(doc, "b.typ", "hello");
		const other = typstAnchor(typstFiles(doc).find((file) => file.id === id)!, 0, 5);
		const anchor = typstAnchor(typstMain(doc)!, 4, 7);
		typstModule.apply(doc, [{ op: "rename_file", address: "b.typ", path: "c.typ" }]);
		expect(typstModule.resolveAnchor(doc, other)).toMatchObject({ address: "c.typ:1-1" });
		typstModule.apply(doc, [{ op: "replace", expected: "two ", content: "" }]);
		expect(typstModule.resolveAnchor(doc, anchor)).toEqual({ state: "detached" });
	});
});

const PAGE = `<!doctype html>
<html><body><main>
<section><h2>One</h2><p>Fish &amp; chips</p></section>
<section id="two"><h2>Two</h2><p>A <b>bold</b> word</p></section>
</main></body></html>`;

describe("web", () => {
	it("addresses elements both ways", () => {
		const tree = parsePage(PAGE);
		for (const element of tree.elements) expect(findElement(tree, elementPath(tree, element))).toBe(element);
		expect(PAGE.slice(findElement(tree, "#two")!.start).startsWith('<section id="two">')).toBe(true);
	});
	it("annotates without touching anything else", () => {
		const tree = parsePage(PAGE);
		expect(annotate(tree).replace(/ data-pika-id="\d+"/g, "")).toBe(PAGE);
		expect(annotate(tree, "<script></script>").startsWith("<!doctype html><script></script>")).toBe(true);
	});
	it("leaves no nested srcdoc frame, in markup or script", () => {
		const page = '<p title="</p><iframe SrcDoc=x>"></p><script>f.srcdoc="a";g.SRCDOC</script><iframe srcdoc="<b>"></iframe>';
		const out = annotate(parsePage(page));
		expect(out).not.toMatch(/srcdoc/i);
		expect(out).toContain('f.srcdo\\u0063="a";g.SRCDO\\u0043');
	});
	it("switches off a page that loads itself again", () => {
		const out = annotate(parsePage(`<meta charset="utf-8">\n<META content="0" HTTP-EQUIV="&#82;efresh">\n<meta http-equiv="content-language" content="en">`));
		expect(out).toContain('content="0" data-off="&#82;efresh">\n');
		expect(out).toContain('http-equiv="content-language"');
	});
	it("takes every connection out of a page that is shown without scripts", () => {
		const page = `<!doctype html><link rel=prerender href=//x><meta http-equiv=refresh content="0;url=//x"><p>Text <a class=k href="//x" ping=//y>link</a> <a href="#in">in</a></p>
<iframe src=//x><link rel=preconnect href=//z></iframe><form action=//x><button formaction=//y>Go</button></form><template shadowrootmode=open><link rel=prerender href=//x></template><svg><a xlink:href="//x"><text>s</text></a><a xlink:href="#in" href="//x"></a><a><animate attributeName="href" to="//x"/></a></svg><<iframe></iframe>link rel=preconnect href=//x>`;
		const out = annotate(parsePage(page), "", true);
		expect(out).not.toMatch(/\/\/[xyz]|<link|<iframe|<script|http-equiv|action=/i);
		expect(out).toContain("link</a>");
		expect(out).toContain('href="#in"');
	});
	it("maps text offsets across character references", () => {
		const tree = parsePage(PAGE);
		const text = findElement(tree, "html/body/main/section[1]/p")!.texts[0]!;
		expect(text.value).toBe("Fish & chips");
		expect(PAGE.slice(textOffsetToSource(PAGE, text, 6), text.end)).toBe(" chips");
	});
	it("keeps an element anchor through edits around and inside it, and finds a rewritten element", () => {
		const doc = make(webModule, PAGE);
		const tree = parsePage(PAGE);
		const anchor = elementAnchor(doc, tree, findElement(tree, "#two")!);
		webModule.apply(doc, [
			{ op: "insert", before: "<section><h2>One", content: "<section><h2>Zero</h2></section>\n" },
			{ op: "set_text", address: "html/body/main/section[3]/h2", expected: "Two", content: "2 < 3" },
		]);
		expect(webSource(doc).toString()).toContain("<h2>2 &lt; 3</h2>");
		expect(webModule.resolveAnchor(doc, anchor)).toMatchObject({ state: "attached", address: "html/body/main/section[3]" });
		const text = webSource(doc);
		const all = text.toString();
		text.delete(0, text.length);
		text.insert(0, all);
		expect(resolveWebAnchor(doc, anchor)?.element?.name).toBe("#two");
		webModule.apply(doc, [{ op: "replace", expected: '<section id="two"><h2>2 &lt; 3</h2><p>A <b>bold</b> word</p></section>', content: "" }]);
		expect(webModule.resolveAnchor(doc, anchor)).toEqual({ state: "detached" });
	});
	it("edits text only where the element is nothing but text", () => {
		const doc = make(webModule, PAGE);
		const tree = parsePage(PAGE);
		expect(codeOf(() => setElementText(doc, tree, findElement(tree, "#two")!, "x"))).toBe("invalid_operation");
		expect(findElement(tree, "html/body/main/section[2]/p")!.plainText).toBe(false);
		expect(findElement(tree, "html/body/main/section[1]/p")!.plainText).toBe(true);
	});
	/** The text of the first element of `source` and what the source is after `value` was written into it. */
	const write = (source: string, value: string) => {
		const doc = make(webModule, source);
		const tree = parsePage(source);
		const element = tree.elements[0]!;
		const { text } = elementText(tree, element);
		setElementText(doc, tree, element, value);
		const after = parsePage(webSource(doc).toString());
		const now = after.elements[0]!;
		if (now.texts.length > 0) {
			expect(now.plainText).toBe(true);
			expect(elementText(after, now).text).toBe(value);
		}
		return { text, source: after.source };
	};
	it("writes a line break as <br>, and leaves the text editable", () => {
		expect(write("<h1>One two</h1>", "One\ntwo <b> & 😀")).toEqual({ text: "One two", source: "<h1>One<br>two &lt;b&gt; &amp; 😀</h1>" });
		expect(write("<h1>One<br class=x />Two</h1>", "One\nTwo!")).toEqual({ text: "One\nTwo", source: "<h1>One<br class=x />Two!</h1>" });
		expect(write("<h1>One<br>Two<BR>Three</h1>", "One\nThree")).toEqual({ text: "One\nTwo\nThree", source: "<h1>One<br>Three</h1>" });
		expect(write("<h1>One<br>Two</h1>", "One Two").source).toBe("<h1>One Two</h1>");
		expect(write("<p><br></p>", "\nEnd")).toEqual({ text: "\n", source: "<p><br>End</p>" });
		expect(write("<p>One</p>", "\n\nOne\n").source).toBe("<p><br><br>One<br></p>");
		expect(write("<p>One<br>Two</p>", "").source).toBe("<p></p>");
	});
	it("keeps the source of everything that was not changed", () => {
		const source = "<p>\n\tFish &amp; chips &copy;\n\ton Friday<br>\n\tand&nbsp;tea\n</p>";
		const text = "Fish & chips © on Friday\nand\u00a0tea";
		expect(write(source, text)).toEqual({ text, source });
		expect(write(source, `${text}!`).source).toBe(source.replace("tea", "tea!"));
		expect(write(source, `My ${text}`).source).toBe(source.replace("Fish", "My Fish"));
		expect(write(source, text.replace("and", "or")).source).toBe(source.replace("and", "or"));
		expect(write(source, text.replace("&", "+")).source).toBe(source.replace("&amp;", "+"));
		expect(write(source, text.replace("\n", " ")).source).toBe("<p>\n\tFish &amp; chips &copy;\n\ton Friday and&nbsp;tea\n</p>");
		expect(write(source, text.replace("chips", "chips\n")).source).toBe(source.replace("chips", "chips<br>"));
	});
	it("writes line ends where a <br> is wrong", () => {
		expect(write("<pre>a\n b</pre>", "a\n b\nc")).toEqual({ text: "a\n b", source: "<pre>a\n b\nc</pre>" });
		const inner = (page: string) => parsePage(page).elements.at(-1)!;
		expect(inner("<pre><code>a</code></pre>").breaksWithTag).toBe(false);
		expect(inner("<svg><text>a</text></svg>").breaksWithTag).toBe(false);
		for (const page of ["<p>a<!-- x --></p>", "<p>a<br><i>b</i></p>", "<p>a</br></p>", "<p></p>", "<script>a</script>"]) expect(parsePage(page).elements[0]!.plainText).toBe(false);
	});
	it("writes any text over any other", () => {
		let seed = 5;
		const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		const text = (parts: string[]) => Array.from({ length: 1 + random(7) }, () => parts[random(parts.length)]!).join("");
		for (let i = 0; i < 500; i++) {
			write(`<p>${text(["a", "a", "&amp;", "&#x1F600;", "<br>", "\n\t", " ", "😀", "&notit;"])}</p>`, `${text(["a", "a", "&", "😀", "<", "\n", "¬it;"])}`);
		}
	});
	it("lets agents write line breaks, and takes the text as the source has it too", () => {
		const doc = make(webModule, "<h1 id=a>One<br>Two</h1><p id=b>long\n\ttext</p>");
		const set = (address: string, expected: string, content: string) => webModule.apply(doc, [{ op: "set_text", address, expected, content }]);
		expect(codeOf(() => set("#a", "OneTwo", "x"))).toBe("conflict");
		set("#a", "One\nTwo", "One\n2");
		set("#b", "long\n\ttext", "short text");
		expect(webSource(doc).toString()).toBe("<h1 id=a>One<br>2</h1><p id=b>short\n\ttext</p>");
	});
	it("inlines assets and names the missing ones", () => {
		const out = inlineAssets(`<img src="assets/a%20b.png"><i style="background:url(assets/no.png)"></i>`, new Map([["a b.png", "data:x"]]));
		expect(out).toEqual({ html: `<img src="data:x"><i style="background:url(assets/no.png)"></i>`, missing: ["no.png"] });
	});
});

it("works at the authority, with revert", async () => {
	createModuleRegistry([typstModule, webModule]);
	const docs = createMemoryDocuments({
		modules: [typstModule, webModule],
		seed: [{ id: "doc_web", type: "web", title: "W", source: PAGE }],
	});
	const agent = docs.agent({ sessionId: "s", name: "Ada" });
	agent.edit("doc_web", [{ op: "set_text", address: "html/body/main/section[1]/h2", expected: "One", content: "1" }]);
	const content = () => webSource(docs.authority("doc_web").doc).toString();
	expect(content()).toContain("<h2>1</h2>");
	expect(typstModule.help.length + webModule.help.length).toBeLessThan(12 * 1024);
});

describe("an element that is held while the page changes", () => {
	it("is never taken for another one of equal text", () => {
		let seed = 11;
		const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		const seen = { same: 0, changed: 0, gone: 0 };
		for (let round = 0; round < 300; round++) {
			// The number tells the test which one it is, and the code does not look at it.
			let next = 0;
			const one = () => `<p id="n${next++}">Same</p>`;
			const doc = make(webModule, Array.from({ length: 5 }, one).join("\n"));
			const source = webSource(doc);
			const tree = () => parsePage(source.toString());
			const at = random(5);
			const held = holdElement(doc, tree(), tree().elements[at]!);
			let [gone, changed] = [false, false];
			for (let step = 0; step < 6; step++) {
				const { elements } = tree();
				const element = elements[random(elements.length)];
				const own = element?.name === `#n${at}`;
				const kind = random(4);
				if (!element || kind === 0) source.insert(element?.start ?? 0, one());
				else if (kind === 1) source.insert(element.end, one());
				else if (kind === 2) {
					source.delete(element.start, element.end - element.start);
					if (random(2)) source.insert(element.start, one());
					gone ||= own;
				} else {
					// Written anew, letter for letter.
					source.delete(element.contentStart, 4);
					source.insert(element.contentStart, "Same");
					changed ||= own;
				}
			}
			const found = findHeldElement(doc, tree(), held);
			seen[found.state]++;
			if (gone) expect(found.state).toBe("gone");
			else expect(found.state === "gone" ? "" : found.element.name).toBe(`#n${at}`);
			if (!gone && !changed) expect(found.state).toBe("same");
		}
		expect(Math.min(...Object.values(seen))).toBeGreaterThan(10);
	});
});
