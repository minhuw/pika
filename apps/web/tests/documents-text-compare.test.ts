/** Which words of an agent's change are drawn as gone, and which are marked as new. */
import { describe, expect, it } from "vitest";
import { compareTexts } from "../src/documents/compareTexts";

/** The new text with `[-old-]` where words went and `{+new+}` around what is new. */
function drawn(before: string, after: string): string {
	let out = "";
	let at = 0;
	for (const { from, to, old } of compareTexts(before, after)) {
		out += after.slice(at, from) + (old && `[-${old}-]`) + (to > from ? `{+${after.slice(from, to)}+}` : "");
		at = to;
	}
	return out + after.slice(at);
}
/** Taking the new words out and putting the old ones back has to give the old text. */
function undone(before: string, after: string): string {
	let out = "";
	let at = 0;
	for (const { from, to, old } of compareTexts(before, after)) {
		out += after.slice(at, from) + old;
		at = to;
	}
	return out + after.slice(at);
}

describe("comparing the old and the new text of a change", () => {
	it("marks whole words, never letters of a word", () => {
		expect(drawn("The quick fox jumps over the lazy dog.", "The quiet fox jumps over the lazy dog.")).toBe(
			"The [-quick-]{+quiet+} fox jumps over the lazy dog.",
		);
		expect(drawn("It took 3.5 s, don't wait for it.", "It took 3.6 s, don't wait for it.")).toBe(
			"It took [-3.5-]{+3.6+} s, don't wait for it.",
		);
		expect(drawn("Größe und Länge bleiben hier gleich.", "Größen und Länge bleiben hier gleich.")).toBe(
			"[-Größe-]{+Größen+} und Länge bleiben hier gleich.",
		);
	});

	it("marks single characters of Chinese", () => {
		expect(drawn("明天我们一起去北京开会。", "明天我们一起去上海开会。")).toBe("明天我们一起去[-北京-]{+上海+}开会。");
		expect(drawn("评论保留 30 天以后清理。", "评论保留 90 天以后清理。")).toBe("评论保留 [-30-]{+90+} 天以后清理。");
	});

	it("shows only what was added, or only what went, however much it is", () => {
		expect(drawn("断网时照常编辑，恢复连接后自动合并。", "断网时照常编辑，本地暂存全部增量，恢复连接后自动合并。")).toBe(
			"断网时照常编辑，{+本地暂存全部增量，+}恢复连接后自动合并。",
		);
		expect(drawn("Two very long.", "Two long.")).toMatch(/^Two (\[-very -\])long\.$/);
		expect(drawn("Short.", `Short${" and much longer than before".repeat(5)}.`)).toBe(
			`Short{+${" and much longer than before".repeat(5)}+}.`,
		);
	});

	it("joins pieces that are close, instead of a scatter", () => {
		expect(drawn("I like the red car and the old house on the hill.", "I like the blue car or the old house on the hill.")).toBe(
			"I like the [-red car and-]{+blue car or+} the old house on the hill.",
		);
		expect(drawn("服务端会按时清理旧的日志，客户端不需要做任何事情。", "服务端会定时清除旧的日志，客户端不需要做任何事情。")).toBe(
			"服务端会[-按时清理-]{+定时清除+}旧的日志，客户端不需要做任何事情。",
		);
	});

	it("strikes the whole sentence and marks the whole new one when most of it differs", () => {
		const [before, after] = ["日志过长时，服务端会清理。", "日志超过 256 KB 或 500 条时，服务端合并出一份新快照，再删除旧的 update。"];
		expect(compareTexts(before, after)).toEqual([{ from: 0, to: after.length, old: before }]);
		expect(drawn("We ship it on Friday.", "The release waits for the review of the team.")).toBe(
			"[-We ship it on Friday.-]{+The release waits for the review of the team.+}",
		);
	});

	it("judges each sentence alone, and leaves the others", () => {
		expect(drawn("第一句不变。日志过长时会清理。最后一句也不变。", "第一句不变。每五百条合并出一份快照。最后一句也不变。")).toBe(
			"第一句不变。[-日志过长时会清理。-]{+每五百条合并出一份快照。+}最后一句也不变。",
		);
		expect(drawn("Alpha one.\nBeta two.\nGamma three.", "Alpha one.\nGamma three.")).toBe("Alpha one.\n[-Beta two.\n-]Gamma three.");
	});

	it("finds nothing in equal texts, and everything beside an empty one", () => {
		expect(compareTexts("Same.", "Same.")).toEqual([]);
		expect(compareTexts("", "New.")).toEqual([{ from: 0, to: 4, old: "" }]);
		expect(compareTexts("Old.", "")).toEqual([{ from: 0, to: 0, old: "Old." }]);
	});

	it("keeps characters of two units and of several parts whole", () => {
		expect(drawn("Mood of the whole team 😀 now.", "Mood of the whole team 😁 now.")).toBe("Mood of the whole team [-😀-]{+😁+} now.");
		expect(drawn("The family 👨‍👩‍👧 is here today.", "The family 👨‍👩‍👦 is here today.")).toBe(
			"The family [-👨‍👩‍👧-]{+👨‍👩‍👦+} is here today.",
		);
	});

	it("always gives the old text back, and leaves no tiny piece between two changes", () => {
		let seed = 7;
		const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		const parts = ["日志", "合并", "。", "，", " ", "update", "the", "KB", "\n", "500", "!", "快照"];
		for (let i = 0; i < 400; i++) {
			const words = Array.from({ length: next(30) }, () => parts[next(parts.length)]);
			const before = words.join("");
			const after = words.flatMap((word) => (next(4) ? [word] : next(2) ? [] : [parts[next(parts.length)], word])).join("");
			expect(undone(before, after)).toBe(before);
			const changes = compareTexts(before, after);
			for (const [index, change] of changes.entries()) if (index > 0) expect(change.from).toBeGreaterThan(changes[index - 1]!.to);
		}
	});

	it("is quick for two texts of 2,000 characters that share little", () => {
		const text = (step: number) => Array.from({ length: 2_000 }, (_, i) => String.fromCharCode(0x4e00 + ((i * step) % 997))).join("");
		const [before, after] = [text(7), text(11)];
		const start = performance.now();
		expect(undone(before, after)).toBe(before);
		expect(performance.now() - start).toBeLessThan(1_000);
	});
});
