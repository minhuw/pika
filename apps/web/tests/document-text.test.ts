import { hunks, letterHunks } from "@pika/docs-text/merge";
import { describe, expect, it } from "vitest";
import { afterOtherEdit, afterOwnEdit, isDocumentPath, type Mark, spliceRaw, toLf, withoutMarks } from "../src/nodes/document-text";

describe("line ends", () => {
	it("changes only the lines that differ", () => {
		expect(spliceRaw("one\r\ntwo\r\nthree\r\n", "one\n2\nthree\n")).toBe("one\r\n2\r\nthree\r\n");
		expect(spliceRaw("a\r\nb\nc\rd\r\n", "a\nb\nC\nd\n")).toBe("a\r\nb\nC\rd\r\n");
	});

	it("ends a new line as its neighbour", () => {
		expect(spliceRaw("one\r\ntwo\n", "one\nnew\ntwo\n")).toBe("one\r\nnew\r\ntwo\n");
		expect(spliceRaw("one\r\ntwo\n", "one\ntwo\nnew\n")).toBe("one\r\ntwo\nnew\n");
		expect(spliceRaw("one\r\n", "new\none\n")).toBe("new\r\none\r\n");
		expect(spliceRaw("one\n", "one\ntwo\n")).toBe("one\ntwo\n");
	});

	it("reads as the text that was asked for, whatever the ends are", () => {
		const ends = ["\n", "\r\n", "\r"];
		for (let n = 0; n < 500; n++) {
			const raw = Array.from({ length: 12 }, (_, i) => `line ${(n * i) % 7}${ends[(n + i * i) % 3]}`).join("");
			const plain = toLf(raw);
			const at = (n * 13) % plain.length;
			const next = `${plain.slice(0, at)}x\ny${plain.slice(at + (n % 20))}`;
			expect(toLf(spliceRaw(raw, next))).toBe(next);
			expect(spliceRaw(raw, plain)).toBe(raw);
		}
	});

	it("never joins two line ends to one, nor touches one away from the edit, for every combination of ends", () => {
		const ends = ["\r", "\n", "\r\n"];
		const lines = (raw: string) => raw.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
		expect(spliceRaw("a\rX\nb", "a\n\nb")).toBe("a\n\nb");
		for (const one of ends)
			for (const two of ends)
				for (const three of ends)
					for (const words of [
						["a", "X", "b", "c"],
						["a", "", "b", "c"],
						["a", "", "", "c"],
					]) {
						const raw = `${words[0]}${one}${words[1]}${two}${words[2]}${three}${words[3]}`;
						const plain = toLf(raw);
						for (let from = 0; from <= plain.length; from++)
							for (let to = from; to <= plain.length; to++)
								for (const insert of ["", "y", "\n", "\ny", "y\n", "y\nz"]) {
									const next = plain.slice(0, from) + insert + plain.slice(to);
									const out = spliceRaw(raw, next);
									expect(toLf(out), JSON.stringify([raw, next])).toBe(next);
									// The first line, when the edit is behind it, and the last one, when it is before it.
									if (from > words[0]!.length + 1 && words[1]) expect(lines(out)[0]).toBe(lines(raw)[0]);
									if (to < plain.length - words[3]!.length - 1 && words[2]) expect(out.endsWith(`${three}${words[3]}`)).toBe(true);
								}
					}
	});

	it("knows Markdown files", () =>
		expect(["a.md", "/b/README.MD", "c.markdown", "d.ts", "md"].map(isDocumentPath)).toEqual([true, true, true, false, false]));
});

/** A text with its marks, edited by both. */
class Marked {
	marks: readonly Mark[] = [];
	constructor(public text: string) {}
	own(next: string) {
		this.marks = afterOwnEdit(this.marks, letterHunks(this.text, next));
		this.text = next;
		return this;
	}
	other(next: string) {
		this.marks = afterOtherEdit(this.text, this.marks, hunks(this.text, next), 1);
		this.text = next;
		return this;
	}
	get shown() {
		return this.marks.map((mark) => [mark.old, this.text.slice(mark.from, mark.to)]);
	}
}

describe("marks", () => {
	const base = "One line here.\n\nTwo lines here.\n\nThree lines here.\n";

	it("marks what others wrote, never what the owner wrote", () => {
		const doc = new Marked(base).own(base.replace("One line", "One typed line"));
		expect(doc.marks).toEqual([]);
		doc.other(doc.text.replace("Two", "2"));
		expect(doc.shown).toEqual([["Two", "2"]]);
		doc.own(`Intro.\n\n${doc.text}`).own(doc.text.replace("Three", "Three more"));
		expect(doc.shown).toEqual([["Two", "2"]]);
	});

	it("does not mark what the owner types at the edge of a mark or inside it", () => {
		const doc = new Marked("Start.\n").other("Start. An agent wrote this.\n").own("Start. An agent wrote this. And I this.\n");
		expect(doc.shown).toEqual([["", " An agent wrote this."]]);
		doc.own("Start. An agent, not me, wrote this. And I this.\n");
		expect(doc.shown.map(([, now]) => now).join("|")).not.toContain("not me");
		expect(withoutMarks(doc.text, doc.marks)).toContain(", not me,");
	});

	it("shows a stale rewrite of the file as a deletion of the owner's words", () => {
		const doc = new Marked(base).own(base.replace("One line here.", "One line here. My words."));
		doc.other(base.replace("Three", "3"));
		expect(doc.shown).toEqual([
			[" My words.", ""],
			["Three", "3"],
		]);
		expect(withoutMarks(doc.text, doc.marks)).toBe(base.replace("One line here.", "One line here. My words."));
	});

	it("keeps the mark of a word that the owner completes", () => {
		const doc = new Marked("The dog sleeps.\n").other("The cat sleeps.\n").own("The cats sleeps.\n");
		expect(doc.shown).toEqual([["dog", "cat"]]);
	});

	it("joins a second change of the same place, and drops a mark that was taken back", () => {
		const doc = new Marked(base).other(base.replace("Two", "2")).other(base.replace("Two", "II"));
		expect(doc.shown).toEqual([["Two", "II"]]);
		doc.other(base);
		expect(doc.marks).toEqual([]);
	});

	it("always gives back the text without the changes of others", () => {
		let seed = 3;
		const random = (below: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return (seed >> 8) % below;
		};
		for (let n = 0; n < 2_000; n++) {
			const doc = new Marked(base);
			for (let i = 0; i < 6; i++) {
				const at = random(doc.text.length);
				const next = `${doc.text.slice(0, at)}${random(3) ? ` w${n}${i} ` : ""}${doc.text.slice(at + random(12))}`;
				const before = withoutMarks(doc.text, doc.marks);
				if (random(2)) doc.own(next);
				else {
					doc.other(next);
					// What others do changes nothing in the text without them.
					expect(withoutMarks(doc.text, doc.marks)).toBe(before);
				}
				let end = -1;
				for (const mark of doc.marks) {
					expect(mark.from).toBeGreaterThanOrEqual(end);
					expect(mark.to).toBeGreaterThanOrEqual(mark.from);
					expect(mark.to).toBeLessThanOrEqual(doc.text.length);
					expect(mark.old !== "" || mark.to > mark.from).toBe(true);
					end = mark.to;
				}
			}
		}
	});
});
