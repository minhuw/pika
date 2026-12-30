import { schema, toMarkdown } from "@pika/docs-text/rich";
import { DOMParser as RichParser } from "prosemirror-model";
import { describe, expect, it } from "vitest";
import { linkAddress } from "../src/documents/modes/text/Overlays";
import { cleanHtml } from "../src/documents/modes/text/paste";

function paste(html: string): { markdown: string; lost: string[] } {
	const { html: clean, lost } = cleanHtml(html);
	const place = document.createElement("div");
	place.innerHTML = clean;
	return { markdown: toMarkdown(RichParser.fromSchema(schema).parse(place)).trim(), lost };
}

describe("paste", () => {
	it("reads a web page", () => {
		expect(
			paste(
				'<h2>T</h2><p>a <em>b</em><script>x()</script></p><pre><code class="language-js">let a;\nb</code></pre><img src="https://e.com/i.png" alt="i">',
			).markdown,
		).toBe("## T\n\na *b*\n\n```js\nlet a;\nb\n```\n\n![i](https://e.com/i.png)");
	});
	it("spreads merged cells instead of shifting the columns", () => {
		const { markdown, lost } = paste("<table><tr><td rowspan=2>a</td><td>b</td></tr><tr><td>c</td></tr></table>");
		expect(markdown).toBe("| a | b |\n| --- | --- |\n|  | c |");
		expect(lost).toEqual(["merged or nested table cells"]);
	});
	it("says when files of the computer cannot come along", () => {
		const { markdown, lost } = paste('<p>x<img src="file:///tmp/a.png"></p>');
		expect(markdown).toBe("x");
		expect(lost).toHaveLength(1);
	});
	it("reads task lists", () => {
		expect(paste('<ul><li><input type="checkbox" checked> a</li><li><input type="checkbox"> b</li></ul>').markdown).toBe(
			"- [x] a\n- [ ] b",
		);
	});
});

it("takes no script address for a link", () => {
	expect(linkAddress("javascript:alert(1)")).toBeNull();
	expect(linkAddress("example.com/a")).toBe("https://example.com/a");
	expect(linkAddress("#part")).toBe("#part");
	expect(linkAddress("mailto:a@b.co")).toBe("mailto:a@b.co");
});
