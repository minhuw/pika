import { describe, expect, it } from "vitest";
import {
	addressedDocument,
	documentIds,
	type MessagePart,
	plainDocuments,
	roomReturnOf,
	serverAddress,
	splitMessage,
	standaloneDocument,
	withDocuments,
} from "../src/lib/documentRefs";
import { plainLine, relayTitle } from "../src/lib/relay";

const SERVER = "https://pika.example/base/";
/** Markdown reads the marks in both as emphasis. */
const A = "doc_ab-_cdEFgh_-ijkLMNop12";
const B = "doc_-_AAAAAAAAAAAAAAAAAA_-";
const C = "doc_CCCCCCCCCCCCCCCCCCCCCC";
const D = "doc_DDDDDDDDDDDDDDDDDDDDDD";
const url = (id: string, server = SERVER) => `${server}workspace/documents/${id}`;
const link = (id: string, label = "Document") => `[${label}](pika-document:${id})`;
const text = (words: string): MessagePart => ({ kind: "text", text: words });
const card = (id: string): MessagePart => ({ kind: "card", id });
const split = (source: string) => splitMessage(source, SERVER);

describe("the address of the server", () => {
	it("comes from the API, with the base path", () => {
		expect(serverAddress("https://pika.example/base/api/v1/")).toBe(SERVER);
		expect(serverAddress("https://pika.example/api/v1/")).toBe("https://pika.example/");
		expect(serverAddress("/api/v1/")).toBe(`${window.location.origin}/`);
	});
});

describe("references in a message", () => {
	it.each([A, B])("makes a card of %s alone on its line, and a link of it inside a sentence", (id) => {
		expect(split(id)).toEqual([card(id)]);
		expect(split(`   ${id}  `)).toEqual([card(id)]);
		expect(split(`Before\n${id}\nafter`)).toEqual([text("Before"), card(id), text("after")]);
		expect(split(`Before\r\n${id}\r\nafter`)).toEqual([text("Before"), card(id), text("after")]);
		expect(split(`See ${id}, please.`)).toEqual([text(`See ${link(id)}, please.`)]);
		expect(split(`看${id}。`)).toEqual([text(`看${link(id)}。`)]);
		expect(split(`- ${id}`)).toEqual([text(`- ${link(id)}`)]);
		expect(split(`> ${id}`)).toEqual([text(`> ${link(id)}`)]);
		expect(split(`**${id}**`)).toEqual([text(`**${link(id)}**`)]);
	});

	it("reads a link of the same server as the bare id", () => {
		expect(split(url(A))).toEqual([card(A)]);
		expect(split(`<${url(A)}>`)).toEqual([card(A)]);
		expect(split(`${url(A)}?view=1#top`)).toEqual([card(A)]);
		expect(split(url(A).replace("pika.example", "PIKA.example:443"))).toEqual([card(A)]);
		expect(split(`See ${url(A)}.`)).toEqual([text(`See ${link(A)}.`)]);
		expect(split(`(${url(B)})`)).toEqual([text(`(${link(B)})`)]);
		expect(split(`看 ${url(A)}，谢谢`)).toEqual([text(`看 ${link(A)}，谢谢`)]);
		expect(split(`${url(A)}?a=1: yes`)).toEqual([text(`${link(A)}: yes`)]);
	});

	it.each([
		["another origin", url(A, "https://other.example/base/")],
		["another scheme", url(A, "http://pika.example/base/")],
		["another base path", url(A, "https://pika.example/")],
		["a name in front of another origin", url(A, "https://pika.example@other.example/base/")],
		["a longer path", `${url(A)}/versions/3`],
		["an address that only holds the id", `https://other.example/?next=${A}`],
	])("leaves a link of %s as it is", (_what, source) => {
		for (const words of [source, `See ${source} there`, `[notes](${source})`, `[${A}](${source})`])
			expect(split(words)).toEqual([text(words)]);
	});

	it("keeps the words of a labelled link", () => {
		expect(split(`Read [the *notes*](${url(A)}) now`)).toEqual([text(`Read ${link(A, "the *notes*")} now`)]);
		expect(split(`[the notes](${A} "Title")`)).toEqual([text(link(A, "the notes"))]);
		// Words that are only the address again are no words.
		expect(split(`Read [${url(A)}](${url(A)})`)).toEqual([text(`Read ${link(A)}`)]);
		expect(split(`[\`code\`](${url(A)})`)).toEqual([text(link(A, "`code`"))]);
		expect(split(`![picture](${url(A)})`)).toEqual([text(`![picture](${url(A)})`)]);
	});

	it.each([
		["inline code", `Run \`${A}\` now`],
		["inline code with two marks", `\`\` a \` ${A} \`\``],
		["inline code over a line", `\`a\n${A}\nb\``],
		["a fence", `\`\`\`\n${A}\n\`\`\``],
		["a fence of tildes with a shorter one inside", `~~~~\n~~~\n${A}\n~~~~`],
		["a fence that never ends", `Look:\n\`\`\`ts\n${A}`],
		["a fence in a quote", `> \`\`\`\n> ${A}\n> \`\`\``],
		["a fence in a list", `- item\n  \`\`\`\n  ${A}\n  \`\`\``],
		["indented code", `Look:\n\n    ${A}\n\n    ${B}`],
		["indented code in a list", `- item\n\n      ${A}`],
		["an attribute", `<a title="${A}">`],
		["a comment", `<!-- ${A} -->`],
		["a definition", `[notes]: ${url(A)}`],
		["a longer word", `${A}x and x${A} and ${A}/part and /${A} and ${A}.md`],
		["a shorter one", A.slice(0, -1)],
	])("leaves %s as it is", (_what, source) => {
		expect(split(source)).toEqual([text(source)]);
		expect(documentIds(source, SERVER)).toEqual([]);
	});

	it("does not take for code what is none", () => {
		expect(split(`One \` mark, ${A}`)).toEqual([text(`One \` mark, ${link(A)}`)]);
		expect(split(`One \` mark\n\n${A} and \` more`)).toEqual([text(`One \` mark\n\n${link(A)} and \` more`)]);
		expect(split(`\\\`${A}\\\``)).toEqual([text(`\\\`${link(A)}\\\``)]);
		expect(split(`- a \` b\n- ${A} \``)).toEqual([text(`- a \` b\n- ${link(A)} \``)]);
		expect(split(`- item\n\n    See ${A}`)).toEqual([text(`- item\n\n    See ${link(A)}`)]);
		expect(split(`A sentence\n    that goes on with ${A}`)).toEqual([text(`A sentence\n    that goes on with ${link(A)}`)]);
		expect(split(`\`\`\`\ncode\n\`\`\`\n${A}`)).toEqual([text("```\ncode\n```"), card(A)]);
		expect(split(`> \`\`\`\n> code\n${A}`)).toEqual([text("> ```\n> code"), card(A)]);
	});

	it("does not make a picture of an exclamation", () => {
		expect(split(`Look!${A}`)).toEqual([text(`Look\\!${link(A)}`)]);
	});

	it("shows three cards at most, and the rest as links", () => {
		expect(split([A, B, C, D].join("\n"))).toEqual([card(A), card(B), card(C), text(link(D))]);
		expect(split(`${A}\n${B}\nand\n${C}\nthen ${D}`)).toEqual([card(A), card(B), text("and"), card(C), text(`then ${link(D)}`)]);
	});

	it("names each document once, cards and links in their order", () => {
		expect(documentIds(`See ${B}\n${A}\n${url(B)} [x](${url(C)}) \`${D}\``, SERVER)).toEqual([B, A, C]);
	});

	it("stays quick with a message of 32 KB that only looks like marks", () => {
		const began = performance.now();
		for (const mark of ["[", "`", "[a](", "<!--", "` ", "https://", "[[a]", "> ", "\\`", "<a ", "[a", "- "])
			split(mark.repeat(32_000 / mark.length) + A);
		expect(performance.now() - began).toBeLessThan(2_000);
	});
});

describe("the canonical address of a document", () => {
	const cloud = (id: string, heading = "") => `doc:cloud:${id}${heading}`;

	it("names the document, with or without a heading, and nothing else does", () => {
		for (const id of [A, B]) {
			for (const heading of ["", "#", "#Next%20steps", "#Next steps", "#标题", "#a#b?c"])
				expect(addressedDocument(cloud(id, heading))).toBe(id);
			expect(addressedDocument(`pika-document:${id}`)).toBe(id);
		}
		for (const address of [
			"doc:cloud:",
			"doc:cloud:doc_short",
			`${cloud(A)}x`,
			`${cloud(A)}?a`,
			`${cloud(A)}\n`,
			` ${cloud(A)}`,
			`DOC:cloud:${A}`,
			`doc:Cloud:${A}`,
			`doc:cloud: ${A}`,
			`doc:cloud:DOC_${A.slice(4)}`,
			`doc:local:n1:${A}`,
			`doc:cloud:javascript:${A}`,
			`javascript:${cloud(A)}`,
			`https://e.com/${cloud(A)}`,
			`pika-document:${A}#h`,
			A,
		])
			expect(addressedDocument(address), address).toBeUndefined();
	});

	it.each([A, B])("is a link with the words of the author: %s", (id) => {
		for (const target of [
			cloud(id),
			cloud(id, "#heading"),
			cloud(id, "#Next%20steps%20%28now%29"),
			`<${cloud(id)}>`,
			`<${cloud(id, "#a heading")}>`,
			`${cloud(id)} "Title"`,
			`${cloud(id, "#h")} 'Title'`,
			`${cloud(id)} (Title)`,
			`${cloud(id)} "a \\" b"`,
		]) {
			const source = `Read [the *Spec*](${target}) now`;
			expect(split(source), target).toEqual([text(`Read ${link(id, "the *Spec*")} now`)]);
			expect(documentIds(source, SERVER), target).toEqual([id]);
			expect(plainDocuments(source), target).toBe("Read the *Spec* now");
		}
		expect(split(`[Spec](${cloud(id)})`)).toEqual([text(link(id, "Spec"))]);
		// Words that are only the address again are no words.
		expect(split(`Read [${cloud(id)}](${cloud(id, "#h")})`)).toEqual([text(`Read ${link(id)}`)]);
	});

	it.each([A, B])("is one reference where it stands bare: %s", (id) => {
		for (const address of [cloud(id), cloud(id, "#Next%20steps"), cloud(id, "#What?"), `<${cloud(id)}>`, `<${cloud(id, "#h")}>`]) {
			expect(split(address), address).toEqual([card(id)]);
			expect(split(`Before\n${address}\nafter`), address).toEqual([text("Before"), card(id), text("after")]);
			expect(split(`${address}\n    after`), address).toEqual([card(id), text("    after")]);
			expect(standaloneDocument(` ${address}\n`, SERVER), address).toBe(id);
		}
		for (const address of [cloud(id), cloud(id, "#h"), cloud(id, "#标题")]) {
			expect(split(`See ${address}, please.`)).toEqual([text(`See ${link(id)}, please.`)]);
			expect(split(`Did you read ${address}?`)).toEqual([text(`Did you read ${link(id)}?`)]);
			expect(split(`(${address}) **${address}**, [${address}]`)).toEqual([text(`(${link(id)}) **${link(id)}**, [${link(id)}]`)]);
			expect(split(`看${address}，谢谢`)).toEqual([text(`看${link(id)}，谢谢`)]);
			expect(plainDocuments(`See <${address}>.`)).toBe("See Document.");
		}
		expect(standaloneDocument(`see ${cloud(id)}`, SERVER)).toBeUndefined();
		expect(standaloneDocument(`[Spec](${cloud(id)})`, SERVER)).toBeUndefined();
	});

	it.each([
		"javascript:alert(1)",
		"data:text/html,x",
		"vbscript:x",
		`doc:local:n1:${A}`,
		"doc:cloud:doc_short",
		`${cloud(A)}x`,
		`${cloud(A)}?a`,
		`DOC:CLOUD:${A}`,
		`doc:cloud:javascript:${A}`,
		`java\nscript:${cloud("doc_short")}`,
	])("is not %j", (address) => {
		for (const source of [address, `See ${address} there`, `[Spec](${address})`, `<${address}>`]) {
			expect(split(source), source).toEqual([text(source)]);
			expect(documentIds(source, SERVER), source).toEqual([]);
		}
	});

	it("stays text inside code", () => {
		for (const source of [`Run \`${cloud(A)}\` now`, `\`[Spec](${cloud(A)})\``, `\`\`\`\n${cloud(A, "#h")}\n\`\`\``]) {
			expect(split(source)).toEqual([text(source)]);
			expect(documentIds(source, SERVER)).toEqual([]);
		}
	});

	it("stays quick when a long message is full of it", () => {
		const began = performance.now();
		for (const mark of [
			cloud(A, "#"),
			cloud(A, "#["),
			`${cloud(A, "#")}${".".repeat(400)}`,
			`:${A}`,
			"doc:cloud:",
			":",
			`[a](${cloud(A)} "`,
		])
			split(mark.repeat(32_000 / mark.length));
		expect(performance.now() - began).toBeLessThan(2_000);
	});
});

describe("a pasted document", () => {
	it("is one only when it stands alone", () => {
		expect(standaloneDocument(` ${url(A)}\n`, SERVER)).toBe(A);
		expect(standaloneDocument(B, SERVER)).toBe(B);
		for (const words of [`see ${A}`, `${A} ${B}`, url(A, "https://other.example/"), `[x](${url(A)})`, ""]) {
			expect(standaloneDocument(words, SERVER)).toBeUndefined();
		}
	});
});

describe("sending documents with a message", () => {
	it("puts each id on a line of its own at the end, where it is a card", () => {
		expect(withDocuments("Hello\n", [A, B])).toBe(`Hello\n${A}\n${B}`);
		expect(withDocuments("", [A])).toBe(A);
		expect(withDocuments("Hello\n", [])).toBe("Hello\n");
		expect(split(withDocuments("- one", [A]))).toEqual([text("- one"), card(A)]);
		expect(split(withDocuments("```\ncode", [A]))).toEqual([text("```\ncode\n```"), card(A)]);
	});
});

describe("a line of plain words", () => {
	it("says Document, or the author's words, and never an id", () => {
		expect(plainDocuments(`See ${A} and [the notes](${url(B)})`)).toBe("See Document and the notes");
		expect(plainLine(`**Draft**: ${A}\n${url(B)}`)).toBe("Draft: Document Document");
		expect(plainLine("a _word_ in `code`")).toBe("a word in code");
	});
});

describe("the title beside a handle", () => {
	it("is the first of name and title that says something else", () => {
		expect(relayTitle({ handle: "minhu", name: "Minhu", title: "Fix the rail" })).toBe("Fix the rail");
		expect(relayTitle({ handle: "Milo", name: "sidebar", title: "Fix the rail" })).toBe("sidebar");
		expect(relayTitle({ handle: "minhu", name: "minhu" })).toBeUndefined();
		expect(relayTitle({ name: "minhu", title: "x" })).toBeUndefined();
	});
});

describe("the way back to a room", () => {
	it("is read only from a state that names one", () => {
		const room = { name: "#release", address: "/workspace/chatrooms/release" };
		expect(roomReturnOf({ room })).toEqual(room);
		for (const state of [null, undefined, {}, { room: { name: "x" } }, "room"]) expect(roomReturnOf(state)).toBeUndefined();
	});
});
