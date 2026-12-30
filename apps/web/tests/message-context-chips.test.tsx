import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { UserPromptBubble } from "../src/nodes/workspace/AgentThreadView";
import { parseSurfaceContextPrefix, prependSurfaceContext, type SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { TimelineItemView } from "../src/session/TimelineItemView";

afterEach(() => cleanup());

const PARK_PAYLOAD =
	"<workspace_context>\n" +
	'<context kind="document-selection" label="Park review" document="doc_MXC3rUc7A21Bk-SdqAegGw" title="Park review" type="text" />\n' +
	"</workspace_context>\n\n" +
	"What is the title of this document? Just answer, no edits.";

describe("Surface context chips in user messages", () => {
	it("parses document, snippet, and code context prefixes while preserving plain messages", () => {
		const parsed = parseSurfaceContextPrefix(PARK_PAYLOAD);
		expect(parsed.text).toBe("What is the title of this document? Just answer, no edits.");
		expect(parsed.chips).toEqual([
			expect.objectContaining({ kind: "document-selection", label: "Park review", title: "Park review", documentType: "text" }),
		]);

		const chips: SurfaceContextChip[] = [
			{
				id: "doc:1",
				kind: "document-selection",
				label: 'Notes & "Plans" · Line 3',
				document: { id: "doc_secret_999", title: 'Notes & "Plans"', type: "text", anchors: ["a1"] },
				snippet: "Quote with </context> inside",
			},
			{
				id: "code:1",
				kind: "code-selection",
				label: "src/app.ts:10-20",
				file: "src/app.ts",
				startLine: 10,
				endLine: 20,
			},
		];
		const raw = prependSurfaceContext("Please revise both.", chips);
		const both = parseSurfaceContextPrefix(raw);
		expect(both.text).toBe("Please revise both.");
		expect(both.chips).toHaveLength(2);
		expect(both.chips[0]).toMatchObject({ kind: "document-selection", label: 'Notes & "Plans" · Line 3', title: 'Notes & "Plans"' });
		expect(both.chips[0]!.snippet).toContain("</context>");
		expect(both.chips[1]).toMatchObject({ kind: "code-selection", label: "src/app.ts:10-20", file: "src/app.ts", lines: "10-20" });

		// Ordinary text mentioning <workspace_context> mid-sentence stays untouched.
		const plain = "Why did <workspace_context> appear here?";
		expect(parseSurfaceContextPrefix(plain)).toEqual({ chips: [], text: plain });
	});

	it("renders UserPromptBubble with a document chip and typed words, never raw XML or document id", () => {
		for (const compact of [true, false]) {
			cleanup();
			const { container } = render(
				<UserPromptBubble surfaceId="u1" text={PARK_PAYLOAD} imageCount={0} optimistic={false} connected compact={compact} />,
			);
			const chip = container.querySelector("[data-message-context-chip='document-selection']");
			expect(chip).not.toBeNull();
			expect(chip!.textContent).toContain("Park review");
			expect(container.textContent).toContain("What is the title of this document? Just answer, no edits.");
			expect(container.textContent).not.toContain("<workspace_context>");
			expect(container.textContent).not.toContain("doc_MXC3rUc7A21Bk-SdqAegGw");
		}
	});

	it("renders archived TimelineItemView user messages with a document chip and no raw XML", () => {
		const { container } = render(
			<TimelineItemView
				item={{
					kind: "user",
					key: "1",
					seq: 1,
					entry: {
						seq: 1,
						offset: 0,
						id: "e1",
						parentId: null,
						timestamp: "2026-12-27T08:00:00Z",
						type: "message",
						raw: { type: "message" },
					},
					content: PARK_PAYLOAD,
				}}
			/>,
		);
		const chip = container.querySelector("[data-message-context-chip='document-selection']");
		expect(chip).not.toBeNull();
		expect(chip!.textContent).toContain("Park review");
		expect(container.textContent).toContain("What is the title of this document? Just answer, no edits.");
		expect(container.textContent).not.toContain("<workspace_context>");
		expect(container.textContent).not.toContain("doc_MXC3rUc7A21Bk-SdqAegGw");
	});
});
