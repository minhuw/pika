import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vitest";
import { toDocx } from "../src/docx.ts";
import { RichDocument } from "../src/rich/index.ts";

const partsOf = (source: string, images?: Parameters<typeof toDocx>[1]) => {
	const files = unzipSync(toDocx(RichDocument.parse(source).doc, images));
	return { files, body: strFromU8(files["word/document.xml"]), numbering: strFromU8(files["word/numbering.xml"]), relations: strFromU8(files["word/_rels/document.xml.rels"]) };
};
const textOf = (body: string) => [...body.matchAll(/<w:t [^>]*>([^<]*)</g)].map((match) => match[1]).join("");

it("writes headings, marks, lists, and tables as Word's own", () => {
	const { body, numbering, relations } = partsOf("# 标题 & <x>\n\n**b** [l](https://e.com/?a=1&b=2)\n\n3. three\n   - deep\n4. four\n\n- [x] done\n\n| a | b |\n| - | -: |\n| 1 | 2 |\n");
	expect(body).toContain('<w:pStyle w:val="Heading1"/>');
	expect(textOf(body)).toBe("标题 &amp; &lt;x&gt;b lthreedeepfour☑ doneab12");
	expect(body).toContain('<w:ilvl w:val="1"/><w:numId w:val="2"/>');
	expect(numbering).toContain('<w:startOverride w:val="3"/>');
	expect(body.match(/<w:tc>/g)).toHaveLength(4);
	expect(relations).toContain('Target="https://e.com/?a=1&amp;b=2" TargetMode="External"');
});

it("embeds an image once and names one it does not have", () => {
	const image = { bytes: new Uint8Array([1, 2, 3]), extension: "png" as const, width: 1204, height: 100 };
	const { files, body, relations } = partsOf("![A](asset:1) ![A](asset:1) ![B](asset:2)\n", new Map([["asset:1", image]]));
	expect(Object.keys(files).filter((name) => name.startsWith("word/media/"))).toEqual(["word/media/image1.png"]);
	expect(relations.match(/relationships\/image/g)).toHaveLength(1);
	expect(body).toContain(`cx="${602 * 9525}" cy="${50 * 9525}"`);
	expect(textOf(body)).toContain("[B: asset:2]");
});

/** The targets of the document's external relationships, in order. */
const targetsOf = (relations: string) => [...relations.matchAll(/Target="([^"]*)" TargetMode="External"/g)].map((match) => match[1]);

it("keeps the target of every link, as a valid URI reference", () => {
	const targets = (hrefs: string[]) => targetsOf(partsOf(hrefs.map((href) => `[x](<${href}>)`).join(" ")).relations);
	expect(targets(["RFC-001.md", "../a/b.md#part-2", "/root?q=1&r=2", "#nowhere", "tel:+49123", "mailto:a@b.c"])).toEqual([
		"RFC-001.md",
		"../a/b.md#part-2",
		"/root?q=1&amp;r=2",
		"#nowhere",
		"tel:+49123",
		"mailto:a@b.c",
	]);
	expect(targets(["my docs/设计.md#第 一", "a%20b%zz 100%.md", 'a\\\\b"c[1]{2}|^`.md', "a#b#c", "说明:一.md", "\u017F\u212A.md"])).toEqual([
		"my%20docs/%E8%AE%BE%E8%AE%A1.md#%E7%AC%AC%20%E4%B8%80",
		"a%20b%25zz%20100%25.md",
		"a%5Cb%22c%5B1%5D%7B2%7D%7C%5E%60.md",
		"a#b%23c",
		"./%E8%AF%B4%E6%98%8E:%E4%B8%80.md",
		"%C5%BF%E2%84%AA.md",
	]);
	expect(targets(["https://例子.中国/路 径", "https:\\\\\\\\e.com\\\\x", "http://[::1]:80/a[1]"])).toEqual([
		"https://xn--fsqu00a.xn--fiqs8s/%E8%B7%AF%20%E5%BE%84",
		"https://e.com/x",
		"http://[::1]:80/a%5B1%5D",
	]);
});

it("writes a link that must not or cannot be opened as text with its address", () => {
	for (const href of [
		"javascript:alert(1)",
		" JavaScript:alert(1)",
		"java&#10;script:alert(1)",
		"data:text/html,x",
		"vbscript:x",
		"http://a:99999999/",
		"https://[bad/",
		"http://",
	]) {
		const { body, relations } = partsOf(`[one **two**](<${href}>) end\n`);
		expect(body).not.toMatch(/hyperlink/i);
		expect(targetsOf(relations)).toEqual([]);
		expect(textOf(body)).toBe(`one two (${href.replace("&#10;", "\n")}) end`);
	}
	expect(textOf(partsOf("<javascript:alert> [empty]()\n").body)).toBe("javascript:alert empty");
});

it("links to headings with bookmarks", () => {
	const { body, relations } = partsOf(
		'[a](#same) [b](#same-1) [c](#same-1-1) [d](#第一章-概述) [e](#%E7%AC%AC%E4%B8%80%E7%AB%A0-%E6%A6%82%E8%BF%B0 "提示") [f](#411-the-code_x) [g](#none) [h](#done-1)\n\n# Same\n\n> ## Same\n\n- ### Same-1\n\n- ## Done!\n- ## done\n\n## 第一章：概述\n\n## 第一章 概述\n\n#### 4.1.1 The `code_x`?\n\n## Unlinked\n',
	);
	const bookmarks = new Map(
		[...body.matchAll(/<w:bookmarkStart w:id="(\d+)" w:name="([A-Za-z]\w{0,39})"\/>(.*?)<w:bookmarkEnd w:id="\1"\/>/g)].map((match) => [
			match[2],
			textOf(match[3]),
		]),
	);
	expect(body.match(/<w:bookmarkStart/g)).toHaveLength(6);
	const linked = [...body.matchAll(/<w:hyperlink w:anchor="([^"]*)"[^>]*>(.*?)<\/w:hyperlink>/g)].map(
		(match) => `${textOf(match[2])}: ${bookmarks.get(match[1])}`,
	);
	expect(linked).toEqual(["a: Same", "b: Same", "c: Same-1", "d: 第一章 概述", "e: 第一章 概述", "f: 4.1.1 The code_x?", "h: done"]);
	expect(body).toContain('w:tooltip="提示"');
	expect(targetsOf(relations)).toEqual(["#none"]);
});

it("writes one hyperlink for the runs of one link, and never shares its relationship with an image", () => {
	const image = { bytes: new Uint8Array([1]), extension: "png" as const, width: 10, height: 10 };
	const { body, relations } = partsOf(
		'![A](asset:1) [one **two**](media/image1.png "a \\"t\\"") [three](media/image1.png)\n',
		new Map([["asset:1", image]]),
	);
	expect(body.match(/<w:hyperlink /g)).toHaveLength(2);
	expect(body).toContain('w:tooltip="a &quot;t&quot;"');
	const embedded = /r:embed="([^"]*)"/.exec(body)?.[1];
	const link = /<w:hyperlink r:id="([^"]*)"/.exec(body)?.[1];
	expect(relations).toContain(
		`Id="${embedded}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>`,
	);
	expect(relations).toContain(
		`Id="${link}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="media/image1.png" TargetMode="External"/>`,
	);
	expect(relations.match(/image1\.png/g)).toHaveLength(2);
});

/** The column widths of the only table, which its cells and its total repeat. */
function widthsOf(source: string, images?: Parameters<typeof toDocx>[1]): number[] {
	const { body } = partsOf(source, images);
	const widths = [...body.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((match) => Number(match[1]));
	expect(body).toContain('<w:tblStyle w:val="TableGrid"/><w:tblW w:w="9026" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr>');
	expect(widths.reduce((sum, width) => sum + width, 0)).toBe(9026);
	for (const row of body.split("<w:tr>").slice(1))
		expect([...row.matchAll(/<w:tcW w:w="(\d+)"/g)].map((match) => Number(match[1]))).toEqual(widths);
	return widths;
}

it("gives columns of short words the width of their words", () => {
	const route = "`/api/workspace/conversations/:conversationId/messages/:messageId/attachments`";
	const table = (last: string) =>
		widthsOf(
			`| Stage | Methods | Route | Handler | Notes |\n| - | - | - | - | - |\n| **1** | \`POST\`, \`DELETE\` | ${last} | \`handleAttachmentRequest\` | A note that is long enough to need several lines in any column |\n`,
		);
	// "Stage" and "Methods" in bold Calibri, "DELETE," in Consolas, each with the cell margins.
	const stage = 493 + 200;
	const methods = 6 * 121 + 55 + 200;
	const fits = table("`/api/messages/:id`");
	expect(fits[0]).toBeGreaterThan(stage);
	expect(fits[1]).toBeGreaterThan(methods);
	expect(fits[2]).toBeGreaterThan(17 * 121 + 200);
	expect(fits[3]).toBeGreaterThan(23 * 121 + 200);
	// The route is wider than the page: only its column gives way.
	const tight = table(route);
	expect(tight[0]).toBeGreaterThan(stage);
	expect(tight[1]).toBeGreaterThan(methods);
	expect(tight[3]).toBeGreaterThan(23 * 121 + 200);
	expect(tight[2]).toBe(Math.max(...tight));
});

it("shrinks the widest columns alike when the words do not fit", () => {
	const long = "x".repeat(60);
	const [no, a, b] = widthsOf(`| No. | A | B |\n| - | - | - |\n| 1 | \`${long}\` | \`${long}${long}\` |\n`);
	expect(no).toBeGreaterThan(200 + 300);
	expect(no).toBeLessThan(700);
	expect(Math.abs(a - b)).toBeLessThanOrEqual(1);
	expect(Math.min(...widthsOf(`|${" x |".repeat(60)}\n|${" - |".repeat(60)}\n`))).toBeGreaterThan(0);
});

it("measures Chinese by the character, hyphens, breaks, formulas, HTML, and images", () => {
	const first = (cell: string, images?: Parameters<typeof toDocx>[1]) =>
		widthsOf(`| ${cell} | b |\n| - | - |\n| | ${"word ".repeat(400)} |\n`, images)[0];
	// Chinese breaks anywhere, so a long sentence asks for its share of the page, not for one line.
	const [chinese, other] = widthsOf(`| ${"中文".repeat(100)} | ${"中文".repeat(100)} | \`${"y".repeat(50)}\` |\n| - | - | - |\n`);
	expect(Math.abs(chinese - other)).toBeLessThanOrEqual(1);
	expect(widthsOf(`| ${"中文".repeat(100)} | \`${"y".repeat(50)}\` |\n| - | - |\n`)[1]).toBeGreaterThan(50 * 121 + 200);
	expect(first("状态")).toBeGreaterThan(2 * 220 + 200);
	expect(first("aaaaaaaaaaaa<br>aaaaaaaaaaaa")).toBeLessThan(first("aaaaaaaaaaaaaaaaaaaaaaaa"));
	expect(first("aaaaaaaaaaaa-aaaaaaaaaaaa")).toBeLessThan(first("aaaaaaaaaaaaaaaaaaaaaaaaa"));
	expect(first("$aaaaaaaaaaaaaaaaaaaaaaaa$")).toBeGreaterThan(first("a"));
	expect(first("<kbd-aaaaaaaaaaaaaaaaaaaa>")).toBeGreaterThan(first("a"));
	expect(first("![](missing-image-address.png)")).toBeGreaterThan(first("a"));
	const wide = { bytes: new Uint8Array([1]), extension: "png" as const, width: 6020, height: 6020 };
	const images = new Map([["asset:1", wide]]);
	const source = `| ![](asset:1) | \`${"y".repeat(40)}\` |\n| - | - |\n| | \`${"y".repeat(40)}\` |\n`;
	const [picture, code] = widthsOf(source, images);
	expect(code).toBeGreaterThan(40 * 121 + 200);
	// The picture is drawn inside its column.
	const drawn = Number(/<wp:extent cx="(\d+)"/.exec(partsOf(source, images).body)?.[1]) / 635;
	expect(drawn).toBeLessThanOrEqual(picture - 200);
	expect(drawn).toBeGreaterThan(picture - 220);
});

it("declares the settings that keep Word out of its compatibility mode", () => {
	const { files, relations } = partsOf("x\n");
	expect(strFromU8(files["word/settings.xml"])).toContain(
		'<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>',
	);
	expect(strFromU8(files["[Content_Types].xml"])).toContain(
		'<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>',
	);
	expect(relations).toContain(
		'Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"',
	);
});

it("writes a link to a document that is not chosen yet as the text it shows", () => {
	const { body } = partsOf("# About [[Road map|the plan]]\n\nSee **[[Road map#Next]]** and [it](#about-the-plan).\n\n| [[A\\|b]] |\n| --- |\n");
	expect(textOf(body)).toBe("About the planSee Road map and it.b");
	expect(body).toContain('<w:hyperlink w:anchor="heading_1">');
});
