import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildParentContext, extractText } from "../src/context.js";

const makeCtx = (entries: unknown[]) => ({ sessionManager: { getBranch: () => entries } }) as unknown as ExtensionContext;
const userMsg = (content: string | unknown[]) => ({ type: "message", message: { role: "user", content } });
const assistantMsg = (blocks: unknown[]) => ({ type: "message", message: { role: "assistant", content: blocks } });

describe("extractText", () => {
	it.each([
		[
			"joins text blocks",
			[
				{ type: "text", text: "a" },
				{ type: "text", text: "b" },
			],
			"a\nb",
		],
		[
			"filters non-text blocks",
			[
				{ type: "text", text: "keep" },
				{ type: "tool_use", name: "x", input: {} },
				{ type: "text", text: "also keep" },
			],
			"keep\nalso keep",
		],
		["missing text field as empty", [{ type: "text" }, { type: "text", text: "x" }], "\nx"],
		["empty array", [], ""],
	])("%s", (_label, blocks, expected) => {
		expect(extractText(blocks)).toBe(expected);
	});
});

describe("buildParentContext", () => {
	it("returns empty string for empty branch or non-extractable entries", () => {
		expect(buildParentContext(makeCtx([]))).toBe("");
		expect(
			buildParentContext(
				makeCtx([
					{ type: "message", message: { role: "tool_result", content: "..." } },
					{ type: "compaction", summary: "" },
				]),
			),
		).toBe("");
	});

	it("formats user+assistant exchanges, block user content, and inline compaction summaries in order", () => {
		const out = buildParentContext(makeCtx([userMsg("hello"), assistantMsg([{ type: "text", text: "hi back" }])]));
		expect(out).toContain("# Parent Conversation Context");
		expect(out).toContain("[User]: hello\n\n[Assistant]: hi back");
		expect(out).toMatch(/# Your Task \(below\)\n$/);

		expect(buildParentContext(makeCtx([userMsg([{ type: "text", text: "from blocks" }])]))).toContain("[User]: from blocks");

		const compacted = buildParentContext(
			makeCtx([
				userMsg("orig question"),
				{ type: "compaction", summary: "we discussed X" },
				assistantMsg([{ type: "text", text: "follow-up" }]),
			]),
		);
		expect(compacted.indexOf("[User]: orig question")).toBeLessThan(compacted.indexOf("[Summary]: we discussed X"));
		expect(compacted.indexOf("[Summary]: we discussed X")).toBeLessThan(compacted.indexOf("[Assistant]: follow-up"));
	});

	it("skips tool_result messages, whitespace-only messages, and non-text-only assistant messages", () => {
		const noToolRes = buildParentContext(
			makeCtx([
				userMsg("real user"),
				{ type: "message", message: { role: "tool_result", content: "noisy tool output" } },
				assistantMsg([{ type: "text", text: "real assistant" }]),
			]),
		);
		expect(noToolRes).not.toContain("noisy tool output");
		expect(noToolRes).toContain("[User]: real user");
		expect(noToolRes).toContain("[Assistant]: real assistant");

		const noWhitespace = buildParentContext(makeCtx([userMsg("   \n  "), assistantMsg([{ type: "text", text: "non-empty" }])]));
		expect(noWhitespace).not.toMatch(/\[User\]:/);
		expect(noWhitespace).toContain("[Assistant]: non-empty");

		const noToolOnly = buildParentContext(makeCtx([userMsg("question"), assistantMsg([{ type: "tool_use", name: "x", input: {} }])]));
		expect(noToolOnly).toContain("[User]: question");
		expect(noToolOnly).not.toContain("[Assistant]:");
	});
});
