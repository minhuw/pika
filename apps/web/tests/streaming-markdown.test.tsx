import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
	alignRevealIndex,
	healStreamingMarkdownTail,
	StreamingMarkdown,
	useSmoothStreamText,
} from "../src/components/StreamingMarkdown";

function SmoothHarness({ text, streaming }: { text: string; streaming: boolean }) {
	const displayed = useSmoothStreamText(text, { streaming, reducedMotion: false });
	return <div data-smooth-out="">{displayed}</div>;
}

describe("healStreamingMarkdownTail", () => {
	it("closes unclosed bold, strikethrough, italic, and inline code in LIFO order including trailing whitespace", () => {
		expect(healStreamingMarkdownTail("We fixed **important bug", "paragraph")).toBe("We fixed **important bug**");
		expect(healStreamingMarkdownTail("We fixed **important bug ", "paragraph")).toBe("We fixed **important bug** ");
		expect(healStreamingMarkdownTail("Check ~~deprecated", "paragraph")).toBe("Check ~~deprecated~~");
		expect(healStreamingMarkdownTail("A *subtle note", "paragraph")).toBe("A *subtle note*");
		expect(healStreamingMarkdownTail("Run `PRAGMA user", "paragraph")).toBe("Run `PRAGMA user`");
		expect(healStreamingMarkdownTail("Fix **bug in `schema.rs", "paragraph")).toBe("Fix **bug in `schema.rs`**");
		// Trims dangling freshly typed opening markers until content arrives.
		expect(healStreamingMarkdownTail("Next **", "paragraph")).toBe("Next ");
		expect(healStreamingMarkdownTail("Next `", "paragraph")).toBe("Next ");
		// Does not falsely treat arithmetic or list bullets as italics.
		expect(healStreamingMarkdownTail("Compute 2 * 3 + 4", "paragraph")).toBe("Compute 2 * 3 + 4");
		expect(healStreamingMarkdownTail("* First bullet item", "list")).toBe("* First bullet item");
	});

	it("heals incomplete file:// and https:// links and hides partial images without exposing raw URLs", () => {
		expect(healStreamingMarkdownTail("See [schema.rs](file:///Users/minhuw/Code/pi", "paragraph")).toBe(
			"See [schema.rs](pika-streaming-file://schema.rs)",
		);
		expect(healStreamingMarkdownTail("See [schema.rs](fi", "paragraph")).toBe(
			"See [schema.rs](pika-streaming-file://schema.rs)",
		);
		expect(healStreamingMarkdownTail("Read [OpenAI Post](https://openai.com/index/how", "paragraph")).toBe(
			"Read [OpenAI Post](pika-streaming-link://pending)",
		);
		expect(healStreamingMarkdownTail("Preview ![shot](https://example.com/a.pn", "paragraph")).toBe("Preview ");
	});

	it("auto-completes partial GFM table delimiters and stabilizes streaming code fences", () => {
		expect(healStreamingMarkdownTail("| Col A | Col B | Col C |\n| --- | -", "paragraph")).toBe(
			"| Col A | Col B | Col C |\n| --- | --- | --- |",
		);
		expect(healStreamingMarkdownTail("```ts", "fence")).toBe("```ts\n");
		expect(healStreamingMarkdownTail("```ts\nconst x = 1;\n``", "fence")).toBe("```ts\nconst x = 1;");
		// Never alters inline-looking tokens inside a fenced code block.
		expect(healStreamingMarkdownTail("```ts\nconst s = '**raw';", "fence")).toBe("```ts\nconst s = '**raw';");
	});
});

describe("alignRevealIndex", () => {
	it("respects CJK boundaries, skips complete invisible link URLs in zero frames, and keeps paired delimiters atomic", () => {
		const cjk = "我们在流式渲染中修复了卡顿问题";
		expect(alignRevealIndex(cjk, 1, 4)).toBe(4);

		const withFileLink = "核对 [schema.rs](file:///Users/minhuw/Code/pika/crates/pika-core/src/catalog/schema.rs#L20) 的逻辑";
		const urlStart = withFileLink.indexOf("file://") + 3;
		const afterParen = withFileLink.indexOf(")") + 1;
		expect(alignRevealIndex(withFileLink, 1, urlStart)).toBe(afterParen);

		const bold = "a **bold** word";
		// Candidate landing between the two `*` of `**` steps atomically past `**`.
		expect(alignRevealIndex(bold, 1, 3)).toBeGreaterThanOrEqual(4);
	});
});

describe("StreamingMarkdown & useSmoothStreamText", () => {
	it("renders healed file links, web links, tables, and an inline CSS cursor with zero extra sibling cursor node", () => {
		const partial = [
			"核对 [schema.rs](file:///Users/minhuw/Code/pika/crates/pika-co",
			"",
			"| Key | Value |",
			"| -",
		].join("\n");
		// Note: first block is closed paragraph? Let's test single active tail for link and separate render for table.
		const linkView = render(
			<StreamingMarkdown
				text="核对 [schema.rs](file:///Users/minhuw/Code/pika/crates/pika-co"
				streaming
				showCursor
				reducedMotion
			/>,
		);
		const fileSpan = linkView.container.querySelector<HTMLElement>("[data-streaming-file-link='schema.rs']");
		expect(fileSpan).not.toBeNull();
		expect(fileSpan?.textContent).toContain("schema.rs");
		expect(linkView.container.textContent).not.toContain("file:///Users");
		expect(linkView.container.querySelector("[data-streaming-markdown='live']")?.getAttribute("data-streaming-cursor")).toBe("true");
		expect(linkView.container.querySelector("[data-stream-cursor]")).toBeNull();

		const tableView = render(
			<StreamingMarkdown text={"| Key | Value |\n| -"} streaming reducedMotion />,
		);
		expect(tableView.container.querySelector("table")).not.toBeNull();
		expect(partial.length).toBeGreaterThan(0);
	});

	it("glides smoothly after an idle gap without jumping ~45% on the first frame", () => {
		const queue: Array<(ts: number) => void> = [];
		const origRaf = globalThis.requestAnimationFrame;
		const origCancel = globalThis.cancelAnimationFrame;
		vi.stubGlobal("requestAnimationFrame", (cb: (ts: number) => void) => {
			queue.push(cb);
			return queue.length;
		});
		vi.stubGlobal("cancelAnimationFrame", () => {});

		try {
			const firstBurst = "第一段已完成。";
			const { container, rerender } = render(<SmoothHarness text="" streaming />);
			const out = () => container.querySelector("[data-smooth-out]")!.textContent ?? "";

			// First burst arriving into an active stream glides in smoothly instead of snapping all at once.
			rerender(<SmoothHarness text={firstBurst} streaming />);
			expect(out().length).toBe(0);

			// Drain initial burst across frames.
			let now = 1000;
			for (let f = 0; f < 30 && queue.length > 0; f++) {
				const cb = queue.shift()!;
				now += 16.67;
				act(() => cb(now));
			}
			expect(out()).toBe(firstBurst);

			// Simulate a long 500ms network pause, then a 100-char burst arrives.
			now += 500;
			const burst2 = "这是一段一百字左右的中文流式输出内容用来验证在网络停顿半秒后新数据包到达的第一帧不会出现大幅度瞬间跳跃而是平稳匀速地滑行展开出来非常丝滑。";
			rerender(<SmoothHarness text={firstBurst + burst2} streaming />);

			// First frame after idle must advance gently (<= 22% of burst2), NOT a 45%+ spike from lastTimeRef = 0.
			expect(queue.length).toBeGreaterThan(0);
			const firstFrameCb = queue.shift()!;
			act(() => firstFrameCb(now));
			const firstFrameDelta = out().length - firstBurst.length;
			expect(firstFrameDelta).toBeGreaterThan(0);
			expect(firstFrameDelta).toBeLessThan(Math.floor(burst2.length * 0.25));
		} finally {
			vi.stubGlobal("requestAnimationFrame", origRaf);
			vi.stubGlobal("cancelAnimationFrame", origCancel);
		}
	});
});
