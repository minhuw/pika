import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import type { AgentAttachEntry } from "../src/nodes/contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { groupTranscriptEntries, StreamingBashBlock, StreamingThinkingBlock, WorklogGroupView, type WorklogBlock } from "../src/nodes/workspace/WorklogGroup";
import { makeAgent as baseAgent, makeThread as baseThread } from "./support/workspace";

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

const makeTurnEntries = (): AgentAttachEntry[] => [
	{ type: "message", id: "u-1", timestamp: "2026-12-05T10:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "Fix the refresh token race" }] } },
	{
		type: "message", id: "a-1", timestamp: "2026-12-05T10:00:01.000Z",
		message: {
			role: "assistant", thinkingDurationMs: 3400, usage: { thinking: 1400 },
			content: [
				{ type: "thinking", thinking: "Assign this.refreshing synchronously before await storage.read()." },
				{ type: "toolCall", id: "tc-grep", name: "ffgrep", arguments: { pattern: "refreshing", path: "packages/protocol/src" } },
			],
		},
	},
	{
		type: "message", id: "tr-grep", timestamp: "2026-12-05T10:00:01.018Z",
		message: {
			role: "toolResult", toolCallId: "tc-grep", toolName: "ffgrep", isError: false,
			content: [{ type: "text", text: "packages/protocol/src/auth.ts:14: private refreshing = null;\npackages/protocol/src/auth.ts:28: if (this.refreshing) return;\npackages/protocol/src/auth.ts:44: this.refreshing = null;" }],
		},
	},
	{ type: "message", id: "a-2", timestamp: "2026-12-05T10:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-edit", name: "edit", arguments: { path: "packages/protocol/src/auth.ts", oldText: "const x = 1;", newText: "const x = 2;\nconst y = 3;" } }] } },
	{ type: "message", id: "tr-edit", timestamp: "2026-12-05T10:00:02.062Z", message: { role: "toolResult", toolCallId: "tc-edit", toolName: "edit", isError: false, content: [{ type: "text", text: "Replaced 1 block" }] } },
	{ type: "message", id: "a-3", timestamp: "2026-12-05T10:00:03.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "pnpm --filter @pika/protocol test" } }] } },
	{ type: "message", id: "tr-bash", timestamp: "2026-12-05T10:00:05.200Z", message: { role: "toolResult", toolCallId: "tc-bash", toolName: "bash", isError: false, content: [{ type: "text", text: "46 passed" }] } },
	{ type: "message", id: "a-4", timestamp: "2026-12-05T10:00:06.000Z", message: { role: "assistant", content: [{ type: "text", text: "Fixed the race condition." }] } },
];

const makeAgent = (overrides = {}) => baseAgent({ agentId: "ag-fold-1", sessionId: "sess-fold-1", rootSessionId: "sess-fold-1", name: "Worker", cwd: "/home/me/pika", runState: "running", ...overrides });
const makeThread = (overrides = {}) => baseThread({ agentId: "ag-fold-1", sessionId: "sess-fold-1", runState: "running", ...overrides });

describe("WorklogGroupView default-folded thinking & tool calls", () => {
	it("extracts thinking duration/tokens, tool execution latencies, and diff stats and stays folded by default both live and settled", () => {
		const block = groupTranscriptEntries(makeTurnEntries()).find((item): item is WorklogBlock => item.kind === "worklog")!;
		expect(block).toMatchObject({ thinkingCount: 1, toolCount: 3, thinkingDurationMs: 3400, toolDurationMs: 18 + 62 + 2200, diffAdded: 2, diffRemoved: 1 });

		const { container, rerender } = render(<WorklogGroupView block={block} isLive />);
		const group = container.querySelector<HTMLElement>("[data-worklog-group]")!;
		expect(group.dataset.worklogExpanded).toBe("false");
		const summary = container.querySelector<HTMLButtonElement>("[data-worklog-summary]")!;
		for (const s of ["Thought 3.4s", "3 tools (2.3s)", "+2", "-1", "Expand"]) expect(summary.textContent).toContain(s);
		expect(summary.textContent).not.toContain("·");

		rerender(<WorklogGroupView block={block} isLive={false} />);
		expect(group.dataset.worklogExpanded).toBe("false");

		fireEvent.click(summary);
		expect(group.dataset.worklogExpanded).toBe("true");
		expect(summary.textContent).toContain("Collapse");

		const thinkingStep = container.querySelector<HTMLElement>("[data-step-kind='thinking']")!;
		expect(thinkingStep.textContent).toContain("3.4s");
		expect(thinkingStep.textContent).toContain("1.4k tok");
		expect([...container.querySelectorAll("[data-step-duration]")].map((el) => el.textContent)).toEqual(["3.4s", "18ms", "62ms", "2.2s"]);

		fireEvent.click(thinkingStep.querySelector("[data-worklog-step-trigger]")!);
		expect(thinkingStep.querySelector("[data-worklog-step-detail]")?.textContent).toContain("Assign this.refreshing synchronously before await storage.read().");

		fireEvent.click(summary);
		expect(group.dataset.worklogExpanded).toBe("false");
		expect(summary.textContent).toContain("Expand");
	});

	it("folds streaming thinking and streaming bash by default in AgentThreadView and expands in 1 click", () => {
		const { container } = render(
			<AgentThreadView
				node="n1" nodeName="mac" home="/home/me" agent={makeAgent()} connected
				thread={makeThread({
					streamingMessages: [{ messageId: "m-stream-1", contentIndex: 0, kind: "thinking_delta", thinking: "Checking lock ordering across concurrent refresh callers.", text: "" }],
					bashExecutions: [{ id: "b-1", command: "pnpm --filter @pika/protocol test", stdout: "PASS packages/protocol/tests/auth.test.ts", stderr: "" }],
				})}
				onAttach={() => {}} onDetach={() => {}} onCommand={async () => {}} onRespond={async () => {}} onStop={async () => {}}
			/>,
		);

		const thinkingBlock = container.querySelector<HTMLElement>("[data-thinking-block]")!;
		expect(thinkingBlock.dataset.thinkingExpanded).toBe("false");
		expect(thinkingBlock.querySelector("[data-thinking-body]")).toBeNull();
		fireEvent.click(thinkingBlock.querySelector("[data-thinking-trigger]")!);
		expect(thinkingBlock.dataset.thinkingExpanded).toBe("true");
		expect(thinkingBlock.querySelector("[data-thinking-body]")?.textContent).toContain("Checking lock ordering across concurrent refresh callers.");

		const bashBlock = container.querySelector<HTMLElement>("[data-bash-stream='b-1']")!;
		expect(bashBlock.dataset.bashExpanded).toBe("false");
		expect(bashBlock.querySelector("[data-bash-body]")).toBeNull();
		fireEvent.click(bashBlock.querySelector("[data-bash-trigger]")!);
		expect(bashBlock.dataset.bashExpanded).toBe("true");
		expect(bashBlock.querySelector("[data-bash-body]")?.textContent).toContain("PASS packages/protocol/tests/auth.test.ts");
	});

	it("renders standalone StreamingThinkingBlock and StreamingBashBlock cleanly", () => {
		const { container } = render(
			<>
				<StreamingThinkingBlock thinking="Tracing race condition" durationMs={1200} tokens={420} />
				<StreamingBashBlock id="cmd-1" command="cargo test" stdout="ok" stderr="" />
			</>,
		);
		expect(container.querySelector("[data-thinking-trigger]")?.textContent).toContain("Thinking 1.2s");
		expect(container.querySelector("[data-thinking-trigger]")?.textContent).toContain("420 tok");
		expect(screen.getByText("cargo test")).toBeTruthy();
	});

	it("auto-scrolls an opened live StreamingThinkingBlock to the latest tokens and respects manual upward scroll", () => {
		const { container, rerender } = render(<StreamingThinkingBlock thinking="Line 1\nLine 2" defaultExpanded />);
		const scrollEl = container.querySelector<HTMLDivElement>("[data-thinking-scroll]")!;
		let mockScrollHeight = 420;
		Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
		Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => 288 });

		mockScrollHeight = 560;
		rerender(<StreamingThinkingBlock thinking="Line 1\nLine 2\nLine 3" defaultExpanded />);
		expect(scrollEl.scrollTop).toBe(560);

		scrollEl.scrollTop = 40;
		fireEvent.scroll(scrollEl);
		mockScrollHeight = 700;
		rerender(<StreamingThinkingBlock thinking="Line 1\nLine 2\nLine 3\nLine 4" defaultExpanded />);
		expect(scrollEl.scrollTop).toBe(40);

		scrollEl.scrollTop = 412;
		fireEvent.scroll(scrollEl);
		mockScrollHeight = 840;
		rerender(<StreamingThinkingBlock thinking="Line 1\nLine 2\nLine 3\nLine 4\nLine 5" defaultExpanded />);
		expect(scrollEl.scrollTop).toBe(840);
	});

	it("renders Markdown (bold, lists, inline code, fenced code blocks) inside both streaming and settled thinking blocks", () => {
		const mdThinking = "### Plan\n\nCheck **lock ordering** in `agent-telemetry.ts`:\n\n- Clamp `effectiveMs` to at least 250ms\n- Apply continuous-time EMA\n\n```ts\nconst alpha = 1 - Math.exp(-dt / 500);\n```";
		const { container } = render(<StreamingThinkingBlock thinking={mdThinking} defaultExpanded />);
		const body = container.querySelector<HTMLElement>("[data-thinking-body]")!;
		expect(body.querySelector(".prose-thinking")).not.toBeNull();
		expect(body.querySelector("h3")?.textContent).toBe("Plan");
		expect(body.querySelector("strong")?.textContent).toBe("lock ordering");
		expect(body.querySelector("code.code-chip")?.textContent).toBe("agent-telemetry.ts");
		expect(body.querySelectorAll("ul li").length).toBe(2);
		expect(body.querySelector("pre")?.textContent).toContain("const alpha = 1 - Math.exp(-dt / 500);");

		const settledBlock = groupTranscriptEntries([{ id: "e-t1", type: "message", parentId: null, timestamp: "2026-12-07T00:00:00.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: mdThinking }] } }])[0];
		expect(settledBlock?.kind).toBe("worklog");
		if (settledBlock?.kind === "worklog") {
			const settled = render(<WorklogGroupView block={settledBlock} defaultExpanded defaultThinkingExpanded />);
			const detail = settled.container.querySelector<HTMLElement>("[data-worklog-step-detail]")!;
			expect(detail.querySelector(".prose-thinking")).not.toBeNull();
			expect(detail.querySelector("strong")?.textContent).toBe("lock ordering");
			expect(detail.querySelector("code.code-chip")?.textContent).toBe("agent-telemetry.ts");
			expect(detail.querySelectorAll("ul li").length).toBe(2);
			settled.unmount();
		}
	});
});
