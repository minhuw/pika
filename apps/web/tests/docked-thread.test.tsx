import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownComponents, streamingMarkdownComponents } from "../src/components/Markdown";
import { dockedThread } from "../src/dev/DockedThreadPreview";
import type { AgentThreadState } from "../src/nodes/client";
import type { AgentAttachEntry, AgentInfo } from "../src/nodes/contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { DOCKED_ACTIONS, DockedWorklog } from "../src/nodes/workspace/DockedWorklog";
import { type DocumentLinks, DocumentLinksContext } from "../src/nodes/workspace/documentLinks";
import { groupTranscriptEntries, type WorklogBlock } from "../src/nodes/workspace/WorklogGroup";

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const nothing = async () => {};
const makeEntry = (id: string, role: "user" | "assistant", text: string, parentId: string | null = null): AgentAttachEntry =>
	({
		type: "message",
		id,
		parentId,
		timestamp: "2026-12-07T10:00:00.000Z",
		message: { role, content: [{ type: "text", text }] },
	}) as AgentAttachEntry;
const links = (over: Partial<DocumentLinks> = {}): DocumentLinks => ({
	id: "doc",
	title: "设计说明",
	subscribe: () => () => {},
	placeOf: () => "3. 合并与冲突",
	open: () => {},
	...over,
});

function show({
	messy = false,
	compact = true,
	beside,
	onCommand = nothing,
}: {
	messy?: boolean;
	compact?: boolean;
	beside?: DocumentLinks;
	onCommand?: () => Promise<void>;
} = {}) {
	const { agent, thread } = dockedThread({ documentId: "doc", now: Date.now(), messy });
	return render(
		<DocumentLinksContext.Provider value={beside}>
			<AgentThreadView
				node="n"
				nodeName="n"
				home="/h"
				agent={agent}
				thread={thread}
				connected
				filePaths={[]}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={nothing}
				onStop={nothing}
				compact={compact}
				hideHeader
			/>
		</DocumentLinksContext.Provider>,
	);
}

beforeEach(() =>
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	),
);
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("A docked conversation", () => {
	it("starts every turn's prose, tables and code at one shared left edge, headless", () => {
		show();
		const bodies = all("[data-docked-turn]");
		expect(bodies.length).toBeGreaterThan(0);
		for (const body of bodies) expect(body.className.split(" ").filter((name) => /^p[lrx]-/.test(name))).toEqual(["px-2.5"]);
		// No repeated speaker headers and no 28px gutter in the docked look.
		expect(document.querySelectorAll("[data-turn-head]").length).toBe(0);
		for (const prose of all("[data-docked-turn] .prose-pika")) expect(prose.className).not.toContain("pl-7");
		for (const text of all("[data-user-surface] p")) expect(text.className).not.toContain("pl-7");
	});

	it("gives a table that streams and one that is settled the same cells, and both a bar that stays", () => {
		const text = "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n";
		const { container } = render(
			<>
				<ReactMarkdown remarkPlugins={[remarkGfm]} components={streamingMarkdownComponents}>
					{text}
				</ReactMarkdown>
				<ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
					{text}
				</ReactMarkdown>
			</>,
		);
		expect(container.querySelectorAll("[data-markdown-table] > [data-markdown-table-scroll] > table").length).toBe(2);
		expect(container.querySelector("[data-md-table-sort]")!.className).toContain("px-(--prose-cell-x,14px) py-(--prose-cell-y,10px)");
		const css = readFileSync("src/styles.css", "utf8");
		expect(css).toContain("padding: var(--prose-cell-y) var(--prose-cell-x);");
		expect(css).toContain("padding-right: calc(var(--prose-cell-x) + 20px);");
	});

	it("keeps every speaker accessible as screen-reader-only text, with the last turn working", () => {
		show();
		const names = [...document.querySelectorAll("[data-docked-turn]")].map(() => null);
		expect(names.length).toBeGreaterThan(0);
		const sr = [...document.querySelectorAll("span.sr-only")].map((el) => el.textContent?.trim() ?? "");
		expect(sr.filter((s) => s.startsWith("You"))).toHaveLength(3);
		expect(sr.filter((s) => s.startsWith("完善文档设计说明"))).toHaveLength(3);
		expect(sr.at(-1)).toContain("Working");
	});

	it("draws each call as a line that opens, with the running one apart from the finished ones", () => {
		show({ beside: links() });
		const steps = all("[data-worklog-step]");
		expect(steps.map((step) => step.dataset.stepStatus)).toEqual(["done", "done", "running"]);
		expect(steps[0]!.textContent).toMatch(/^Searchedcompact6 hits · 2\.1 spackages\/docs-worker\/src$/);
		expect(steps[2]!.textContent).toMatch(/^Runningdu -sh snapshots\/\*\d+ s$/);
		expect(steps[2]!.querySelector("[data-working-ring]")).not.toBeNull();
		const trigger = steps[0]!.querySelector<HTMLElement>("[data-worklog-step-trigger]")!;
		expect(trigger.getAttribute("aria-label")).toBe("Searched compact: details");
		fireEvent.click(trigger);
		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		expect(steps[0]!.querySelector("[data-worklog-step-detail]")!.textContent).toContain("log.ts");
	});

	it("leads from an edit to its place in the document beside it, and nowhere when the place is not known", () => {
		const open = vi.fn();
		show({ beside: links({ open }) });
		expect(q("[data-document-link]")!.textContent).toBe("3. 合并与冲突");
		fireEvent.click(q("[data-document-link]")!);
		expect(open).toHaveBeenCalledWith({ summary: expect.stringContaining("Edited a paragraph"), at: expect.any(Number) });
		cleanup();
		// The kind of the block is in the tip and the label; the words on one line are the document and the section.
		show({ beside: links({ placeOf: () => "3. 合并与冲突 · Paragraph" }) });
		const link = q("[data-document-link]")!;
		expect([link.textContent, link.dataset.tip, link.getAttribute("aria-label")]).toEqual([
			"3. 合并与冲突",
			"设计说明 · 3. 合并与冲突 · Paragraph",
			"Show in document: 设计说明 · 3. 合并与冲突 · Paragraph",
		]);
		expect(link.className).toContain("h-6");
		cleanup();
		show({ beside: links({ placeOf: () => undefined }) });
		expect([q("[data-document-link]"), q("[data-document-chip]")!.textContent]).toEqual([null, "设计说明"]);
		cleanup();
		show();
		expect([q("[data-document-chip]"), q("[data-tool-name='document_edit']")!.textContent]).toEqual([null, "Editeda document"]);
	});

	it("keeps thoughts and earlier calls behind one line, and says in words what failed", () => {
		show({ messy: true, beside: links() });
		const group = q("[data-worklog-group]")!;
		const before = group.querySelectorAll("[data-worklog-step]").length;
		expect(before).toBe(4);
		expect(group.textContent).toContain("Could not edit");
		const summary = group.querySelector<HTMLElement>("[data-worklog-summary]")!;
		expect(summary.textContent).toBe("Thought 4.2 s · 3 earlier steps");
		fireEvent.click(summary);
		expect(summary.getAttribute("aria-expanded")).toBe("true");
		expect(group.querySelectorAll("[data-worklog-step]")).toHaveLength(8);
		expect(group.querySelector("[data-step-kind='thinking']")).not.toBeNull();
	});

	it("still copies, forks, and goes to a branch from a message and from a block of calls", () => {
		const onCommand = vi.fn(nothing);
		show({ onCommand });
		for (const selector of [
			"[data-agent-user-prompt] [data-entry-copy]",
			"[data-agent-assistant] [data-entry-copy]",
			"[data-agent-assistant] [data-entry-navigate]",
		])
			expect(q(selector), selector).not.toBeNull();
		fireEvent.click(q("[data-worklog-fork]")!);
		fireEvent.click(q("[data-agent-assistant] [data-entry-fork]")!);
		expect(onCommand.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
			{ type: "fork", entryId: expect.any(String) },
			{ type: "fork", entryId: expect.any(String) },
		]);
	});

	it("renders docked user-bubble actions inside the shared docked overlay", () => {
		show();
		const bubble = q("[data-agent-user-prompt]")!;
		expect(bubble).not.toBeNull();
		const overlay = bubble.querySelector<HTMLElement>("[data-entry-copy]")?.closest("div")?.parentElement;
		expect(overlay, "user-bubble actions overlay").not.toBeNull();
		expect(overlay!.className).toBe(DOCKED_ACTIONS);
		expect(overlay!.className).not.toContain("top-1");
		expect(overlay!.querySelector("[data-entry-copy]")).not.toBeNull();
	});

	it("gives only a later compact user row the measured 24px gap on the virtualized path", async () => {
		const proto = HTMLElement.prototype;
		const saved = {
			clientHeight: Object.getOwnPropertyDescriptor(proto, "clientHeight"),
			clientWidth: Object.getOwnPropertyDescriptor(proto, "clientWidth"),
			scrollHeight: Object.getOwnPropertyDescriptor(proto, "scrollHeight"),
		};
		const VIEWPORT = 20_000;
		const isStream = (el: HTMLElement) => el.hasAttribute("data-agent-stream");
		Object.defineProperty(proto, "clientHeight", {
			configurable: true,
			get(this: HTMLElement) {
				return isStream(this) ? VIEWPORT : 0;
			},
		});
		Object.defineProperty(proto, "clientWidth", {
			configurable: true,
			get(this: HTMLElement) {
				return isStream(this) ? 1200 : 0;
			},
		});
		Object.defineProperty(proto, "scrollHeight", {
			configurable: true,
			get(this: HTMLElement) {
				return isStream(this) ? VIEWPORT : 0;
			},
		});
		try {
			// 62+ historical grouped items (threshold 60, live tail keeps the last 2):
			// first grouped item is a user entry, later one is the user row under test.
			const entries: AgentAttachEntry[] = [makeEntry("v-u0", "user", "First prompt")];
			for (let i = 1; i <= 62; i++) {
				entries.push(makeEntry(`v-a${i}`, "assistant", `Answer ${i}`, entries.at(-1)!.id));
				if (i === 31) entries.push(makeEntry("v-u1", "user", "Later prompt", entries.at(-1)!.id));
			}
			const agent = {
				agentId: "atlas-virtual",
				sessionId: "sess-atlas-virtual",
				rootSessionId: "sess-atlas-virtual",
				cwd: "/h",
				name: "Virtual docked",
				runState: "idle",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: entries.at(-1)!.id,
				provider: "anthropic",
				model: "claude-opus-5-6",
				thinking: "medium",
				pendingRequests: [],
				createdAt: 1_700_000_000_000,
				updatedAt: 1_700_000_000_000,
			} as unknown as AgentInfo;
			const thread = {
				agentId: agent.agentId,
				attached: true,
				generation: 1,
				sessionId: agent.sessionId,
				leafId: agent.leafId,
				entries,
				hasMoreBefore: false,
				resync: false,
				runState: "idle",
				streamingMessages: [],
				bashExecutions: [],
				processes: [],
				loadedEntries: {},
				notices: [],
			} as unknown as AgentThreadState;
			render(
				<DocumentLinksContext.Provider value={links()}>
					<AgentThreadView
						node="n"
						nodeName="n"
						home="/h"
						agent={agent}
						thread={thread}
						connected
						filePaths={[]}
						onAttach={() => {}}
						onDetach={() => {}}
						onCommand={nothing}
						onRespond={nothing}
						onStop={nothing}
						compact
						hideHeader
					/>
				</DocumentLinksContext.Provider>,
			);
			await waitFor(() => expect(q("[data-transcript-virtualized='true']")).not.toBeNull(), { timeout: 10_000 });
			const row0 = q("[data-transcript-virtualized='true'] > [data-index='0']")!;
			expect(row0, "virtualized index 0 row").not.toBeNull();
			expect(row0.className).not.toContain("pt-4");
			expect(row0.querySelector("[data-agent-user-prompt]")).not.toBeNull();
			const rows = all("[data-transcript-virtualized='true'] > [data-index]");
			const laterUser = rows.find((row) => Number(row.dataset.index) > 0 && row.querySelector("[data-agent-user-prompt]"));
			expect(laterUser, "later virtualized user row").toBeDefined();
			expect(laterUser!.className).toContain("pt-4");
		} finally {
			for (const [key, descriptor] of Object.entries(saved)) {
				if (descriptor) Object.defineProperty(proto, key, descriptor);
				else delete (proto as unknown as Record<string, unknown>)[key];
			}
		}
	});

	it("does not change the big conversation", () => {
		show({ compact: false });
		expect(q("[data-turn-head]")).toBeNull();
		expect(q("[data-worklog-group]")!.dataset.worklogExpanded).toBe("false");
		expect(q("[data-worklog-step]")).toBeNull();
		expect(q("[data-run-directive='1']")!.textContent).not.toContain("#1");
	});

	it("renders document_output, document_links, document_picture, and document_script with friendly verbs and DocumentChip instead of raw doc IDs", () => {
		const docId = "doc_cXfL1iNUSPXVh1234";
		const makeDocBlock = (
			calls: Array<{ id: string; name: string; args: Record<string, unknown>; result?: { text: string; isError?: boolean } }>,
		): WorklogBlock => {
			const entries: AgentAttachEntry[] = [
				{
					type: "message",
					id: "a-doc",
					parentId: null,
					timestamp: "2026-12-30T10:00:00.000Z",
					message: {
						role: "assistant",
						content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
					},
				} as AgentAttachEntry,
				...calls.flatMap((c): AgentAttachEntry[] =>
					c.result
						? [
								{
									type: "message",
									id: `tr-${c.id}`,
									parentId: "a-doc",
									timestamp: "2026-12-30T10:00:01.000Z",
									message: {
										role: "toolResult",
										toolCallId: c.id,
										toolName: c.name,
										isError: c.result.isError ?? false,
										content: [{ type: "text", text: c.result.text }],
									},
								} as AgentAttachEntry,
							]
						: [],
				),
			];
			return groupTranscriptEntries(entries).find((item): item is WorklogBlock => item.kind === "worklog")!;
		};

		const doneBlock = makeDocBlock([
			{ id: "c-out", name: "document_output", args: { documentId: docId }, result: { text: "It compiled (tectonic)." } },
			{ id: "c-lnk", name: "document_links", args: { documentId: docId }, result: { text: "No links and no tags." } },
			{
				id: "c-pic",
				name: "document_picture",
				args: { documentId: docId, address: "slide-1" },
				result: { text: "Slide 1, 1280×720 pixels" },
			},
			{
				id: "c-scr",
				name: "document_script",
				args: { documentId: docId, script: "return 1;", summary: "Update slide 1" },
				result: { text: "ok" },
			},
		]);

		// Beside open document: renders friendly verbs + DocumentChip with document title ("Untitled"), never raw docId or tool name.
		const besideUntitled = links({ id: docId, title: "Untitled", placeOf: () => undefined });
		const { rerender } = render(
			<DocumentLinksContext.Provider value={besideUntitled}>
				<DockedWorklog block={doneBlock} expanded />
			</DocumentLinksContext.Provider>,
		);
		expect(q("[data-tool-name='document_output']")!.textContent).toBe("Checked output ofUntitled");
		expect(q("[data-tool-name='document_links']")!.textContent).toBe("Read links ofUntitled");
		expect(q("[data-tool-name='document_picture']")!.textContent).toBe("ViewedUntitled");
		expect(q("[data-tool-name='document_script']")!.textContent).toBe("UpdatedUntitled");
		expect(all("[data-document-chip]").map((el) => [el.dataset.documentChip, el.textContent])).toEqual([
			[docId, "Untitled"],
			[docId, "Untitled"],
			[docId, "Untitled"],
			[docId, "Untitled"],
		]);
		expect(document.body.textContent).not.toContain(docId);
		expect(document.body.textContent).not.toContain("document_output");

		// Without DocumentLinksContext: falls back to "a document", never raw docId.
		rerender(<DockedWorklog block={doneBlock} expanded />);
		expect(q("[data-tool-name='document_output']")!.textContent).toBe("Checked output ofa document");
		expect(q("[data-tool-name='document_links']")!.textContent).toBe("Read links ofa document");
		expect(q("[data-tool-name='document_picture']")!.textContent).toBe("Vieweda document");
		expect(q("[data-tool-name='document_script']")!.textContent).toBe("Updateda document");
		expect(document.body.textContent).not.toContain(docId);

		// Running & failed verb tenses for all of these tools.
		const liveAndFailedBlock = makeDocBlock([
			{ id: "c-out-run", name: "document_output", args: { documentId: docId } },
			{ id: "c-lnk-run", name: "document_links", args: { documentId: docId } },
			{ id: "c-pic-run", name: "document_picture", args: { documentId: docId } },
			{ id: "c-scr-run", name: "document_script", args: { documentId: docId, script: "return 1;" } },
			{ id: "c-out-err", name: "document_output", args: { documentId: docId }, result: { text: "No window open", isError: true } },
			{ id: "c-lnk-err", name: "document_links", args: { documentId: docId }, result: { text: "Too old", isError: true } },
			{ id: "c-pic-err", name: "document_picture", args: { documentId: docId }, result: { text: "No picture", isError: true } },
			{
				id: "c-scr-err",
				name: "document_script",
				args: { documentId: docId, script: "throw 1;" },
				result: { text: "Error", isError: true },
			},
		]);
		rerender(
			<DocumentLinksContext.Provider value={besideUntitled}>
				<DockedWorklog block={liveAndFailedBlock} isLive expanded />
			</DocumentLinksContext.Provider>,
		);
		expect(q("[data-worklog-step='a-doc:tool:c-out-run']")!.textContent).toContain("Checking output of");
		expect(q("[data-worklog-step='a-doc:tool:c-lnk-run']")!.textContent).toContain("Reading links of");
		expect(q("[data-worklog-step='a-doc:tool:c-pic-run']")!.textContent).toContain("Viewing");
		expect(q("[data-worklog-step='a-doc:tool:c-scr-run']")!.textContent).toContain("Updating");
		expect(q("[data-worklog-step='a-doc:tool:c-out-err']")!.textContent).toContain("Could not check output of");
		expect(q("[data-worklog-step='a-doc:tool:c-lnk-err']")!.textContent).toContain("Could not read links of");
		expect(q("[data-worklog-step='a-doc:tool:c-pic-err']")!.textContent).toContain("Could not view");
		expect(q("[data-worklog-step='a-doc:tool:c-scr-err']")!.textContent).toContain("Could not update");
		expect(document.body.textContent).not.toContain(docId);
	});
});
