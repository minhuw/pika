import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { MarkdownFileOpenerContext, type MarkdownFileTarget } from "../src/components/Markdown";
import type { AgentAttachEntry } from "../src/nodes/contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import {
	extractThinkingHeading,
	groupTranscriptEntries,
	StreamingBashBlock,
	StreamingThinkingBlock,
	stripCwdFromBashCommand,
	stripCwdPrefix,
	summarizeToolCall,
	type WorklogBlock,
	WorklogGroupView,
} from "../src/nodes/workspace/WorklogGroup";
import { makeAgent as baseAgent, makeThread as baseThread } from "./support/workspace";

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

const makeTurnEntries = (): AgentAttachEntry[] => [
	{
		type: "message",
		id: "u-1",
		timestamp: "2026-12-05T10:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text: "Fix the refresh token race" }] },
	},
	{
		type: "message",
		id: "a-1",
		timestamp: "2026-12-05T10:00:01.000Z",
		message: {
			role: "assistant",
			thinkingDurationMs: 3400,
			usage: { thinking: 1400 },
			content: [
				{ type: "thinking", thinking: "Assign this.refreshing synchronously before await storage.read()." },
				{ type: "toolCall", id: "tc-grep", name: "ffgrep", arguments: { pattern: "refreshing", path: "packages/protocol/src" } },
			],
		},
	},
	{
		type: "message",
		id: "tr-grep",
		timestamp: "2026-12-05T10:00:01.018Z",
		message: {
			role: "toolResult",
			toolCallId: "tc-grep",
			toolName: "ffgrep",
			isError: false,
			content: [
				{
					type: "text",
					text: "packages/protocol/src/auth.ts:14: private refreshing = null;\npackages/protocol/src/auth.ts:28: if (this.refreshing) return;\npackages/protocol/src/auth.ts:44: this.refreshing = null;",
				},
			],
		},
	},
	{
		type: "message",
		id: "a-2",
		timestamp: "2026-12-05T10:00:02.000Z",
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "tc-edit",
					name: "edit",
					arguments: { path: "packages/protocol/src/auth.ts", oldText: "const x = 1;", newText: "const x = 2;\nconst y = 3;" },
				},
			],
		},
	},
	{
		type: "message",
		id: "tr-edit",
		timestamp: "2026-12-05T10:00:02.062Z",
		message: {
			role: "toolResult",
			toolCallId: "tc-edit",
			toolName: "edit",
			isError: false,
			content: [{ type: "text", text: "Replaced 1 block" }],
		},
	},
	{
		type: "message",
		id: "a-3",
		timestamp: "2026-12-05T10:00:03.000Z",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "pnpm --filter @pika/protocol test" } }],
		},
	},
	{
		type: "message",
		id: "tr-bash",
		timestamp: "2026-12-05T10:00:05.200Z",
		message: {
			role: "toolResult",
			toolCallId: "tc-bash",
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "46 passed" }],
		},
	},
	{
		type: "message",
		id: "a-4",
		timestamp: "2026-12-05T10:00:06.000Z",
		message: { role: "assistant", content: [{ type: "text", text: "Fixed the race condition." }] },
	},
];

const makeAgent = (overrides = {}) =>
	baseAgent({
		agentId: "ag-fold-1",
		sessionId: "sess-fold-1",
		rootSessionId: "sess-fold-1",
		name: "Worker",
		cwd: "/home/me/pika",
		runState: "running",
		...overrides,
	});
const makeThread = (overrides = {}) => baseThread({ agentId: "ag-fold-1", sessionId: "sess-fold-1", runState: "running", ...overrides });

describe("WorklogGroupView default-folded thinking & tool calls", () => {
	it("extracts thinking duration/tokens, tool execution latencies, and diff stats and stays folded by default both live and settled", () => {
		const block = groupTranscriptEntries(makeTurnEntries()).find((item): item is WorklogBlock => item.kind === "worklog")!;
		expect(block).toMatchObject({
			thinkingCount: 1,
			toolCount: 3,
			thinkingDurationMs: 3400,
			toolDurationMs: 18 + 62 + 2200,
			diffAdded: 2,
			diffRemoved: 1,
		});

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
		expect([...container.querySelectorAll("[data-step-duration] [data-duration-value]")].map((el) => el.textContent)).toEqual([
			"3.4",
			"18",
			"62",
			"2.2",
		]);
		expect([...container.querySelectorAll("[data-step-duration] [data-duration-unit]")].map((el) => el.textContent)).toEqual([
			"s",
			"ms",
			"ms",
			"s",
		]);
		expect([...container.querySelectorAll<HTMLElement>("[data-step-duration]")].map((el) => el.dataset.durationTier)).toEqual([
			"medium",
			"fast",
			"fast",
			"medium",
		]);

		fireEvent.click(thinkingStep.querySelector("[data-worklog-step-trigger]")!);
		expect(thinkingStep.querySelector("[data-worklog-step-detail]")?.textContent).toContain(
			"Assign this.refreshing synchronously before await storage.read().",
		);

		fireEvent.click(summary);
		expect(group.dataset.worklogExpanded).toBe("false");
		expect(summary.textContent).toContain("Expand");
	});

	it("folds streaming thinking and streaming bash by default in AgentThreadView and expands in 1 click", () => {
		const { container } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home="/home/me"
				agent={makeAgent()}
				connected
				thread={makeThread({
					streamingMessages: [
						{
							messageId: "m-stream-1",
							contentIndex: 0,
							kind: "thinking_delta",
							thinking: "Checking lock ordering across concurrent refresh callers.",
							text: "",
						},
					],
					bashExecutions: [
						{ id: "b-1", command: "pnpm --filter @pika/protocol test", stdout: "PASS packages/protocol/tests/auth.test.ts", stderr: "" },
					],
				})}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const thinkingBlock = container.querySelector<HTMLElement>("[data-thinking-block]")!;
		expect(thinkingBlock.dataset.thinkingExpanded).toBe("false");
		expect(thinkingBlock.querySelector("[data-thinking-body]")).toBeNull();
		fireEvent.click(thinkingBlock.querySelector("[data-thinking-trigger]")!);
		expect(thinkingBlock.dataset.thinkingExpanded).toBe("true");
		expect(thinkingBlock.querySelector("[data-thinking-body]")?.textContent).toContain(
			"Checking lock ordering across concurrent refresh callers.",
		);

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
		const mdThinking =
			"### Plan\n\nCheck **lock ordering** in `agent-telemetry.ts`:\n\n- Clamp `effectiveMs` to at least 250ms\n- Apply continuous-time EMA\n\n```ts\nconst alpha = 1 - Math.exp(-dt / 500);\n```";
		const { container } = render(<StreamingThinkingBlock thinking={mdThinking} defaultExpanded />);
		const body = container.querySelector<HTMLElement>("[data-thinking-body]")!;
		expect(body.querySelector(".prose-thinking")).not.toBeNull();
		expect(body.querySelector("h3")?.textContent).toBe("Plan");
		expect(body.querySelector("strong")?.textContent).toBe("lock ordering");
		expect(body.querySelector("code.code-chip")?.textContent).toBe("agent-telemetry.ts");
		expect(body.querySelectorAll("ul li").length).toBe(2);
		expect(body.querySelector("pre")?.textContent).toContain("const alpha = 1 - Math.exp(-dt / 500);");

		const settledBlock = groupTranscriptEntries([
			{
				id: "e-t1",
				type: "message",
				parentId: null,
				timestamp: "2026-12-07T00:00:00.000Z",
				message: { role: "assistant", content: [{ type: "thinking", thinking: mdThinking }] },
			},
		])[0];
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

	it("folds follow-up live thinking into the trailing WorklogGroupView with a single spinner, hides 0ms tool durations, and settles once prose streams", () => {
		const zeroMsEntries: AgentAttachEntry[] = [
			{
				type: "message",
				id: "u-z",
				timestamp: "2026-12-18T14:40:00.000Z",
				message: { role: "user", content: [{ type: "text", text: "Check workers" }] },
			},
			{
				type: "message",
				id: "a-z1",
				timestamp: "2026-12-18T14:40:01.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Checking active workers." },
						{ type: "toolCall", id: "tc-ws", name: "worker", arguments: { action: "status" } },
					],
				},
			},
			{
				type: "message",
				id: "tr-z1",
				timestamp: "2026-12-18T14:40:01.000Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-ws",
					toolName: "worker",
					isError: false,
					content: [{ type: "text", text: "4 running" }],
				},
			},
		];

		const { container, rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home="/home/me"
				agent={makeAgent()}
				connected
				thread={makeThread({
					entries: zeroMsEntries,
					streamingMessages: [
						{
							messageId: "m-z2",
							contentIndex: 0,
							kind: "thinking_delta",
							thinking: "I'm waiting on four reviews that are still running.",
							text: "",
						},
					],
				})}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		// Single unified live worklog row — never two stacked spinning rows, never `(0ms)`, never stale finished tool preview.
		expect(container.querySelectorAll("[data-worklog-group]").length).toBe(1);
		expect(container.querySelector("[data-thinking-block]")).toBeNull();
		const summary = container.querySelector<HTMLElement>("[data-worklog-summary]")!;
		expect(summary.textContent).toContain("Thinking");
		expect(summary.textContent).toContain("1 tool");
		expect(summary.textContent).not.toContain("(0ms)");
		expect(summary.textContent).not.toContain("worker status");
		expect(container.querySelector("[data-worklog-live-preview]")?.textContent).toContain("I'm waiting on four reviews");
		expect(container.querySelector("[data-worklog-group]")?.getAttribute("data-worklog-live")).toBe("true");

		// Once final assistant prose starts streaming, the preceding worklog settles (no spinner) while prose streams below.
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home="/home/me"
				agent={makeAgent()}
				connected
				thread={makeThread({
					entries: zeroMsEntries,
					streamingMessages: [
						{
							messageId: "m-z2",
							contentIndex: 1,
							kind: "text_delta",
							thinking: "I'm waiting on four reviews that are still running.",
							text: "All four reviews are still running.",
						},
					],
				})}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		expect(container.querySelector("[data-worklog-group]")?.getAttribute("data-worklog-live")).toBe("false");
		expect(container.querySelector("[data-thinking-block]")).toBeNull();
		expect(container.querySelector("[data-agent-streaming='m-z2']")?.textContent).toContain("All four reviews are still running.");
	});

	it("strips cwd prefixes from paths and Bash commands, shows exit codes and durations by default, and supports flat / grouped / actions layouts without nesting tools under thoughts", () => {
		const cwd = "/Users/minhuw/Code/tokenzhang.com";
		expect(stripCwdPrefix(`${cwd}/src/components/HomePage.astro`, cwd)).toBe("src/components/HomePage.astro");
		expect(stripCwdFromBashCommand(`cd ${cwd} && git commit -q -m "fix"`, cwd)).toBe('git commit -q -m "fix"');
		expect(stripCwdFromBashCommand(`cd "${cwd}" && git status --short`, cwd)).toBe("git status --short");

		const entries: AgentAttachEntry[] = [
			{
				type: "message",
				id: "a-w1",
				timestamp: "2026-12-18T15:30:00.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Checking status, lint, and git diff." },
						{ type: "toolCall", id: "t-w", name: "worker", arguments: { action: "status" } },
						{ type: "toolCall", id: "t-l", name: "agents_md_lint", arguments: {} },
						{ type: "toolCall", id: "t-b", name: "bash", arguments: { command: `cd ${cwd} && git status --short` } },
						{
							type: "toolCall",
							id: "t-e",
							name: "edit",
							arguments: { path: `${cwd}/src/components/HomePage.astro`, oldText: "a", newText: "b" },
						},
					],
				},
			},
			{
				type: "message",
				id: "r-w",
				timestamp: "2026-12-18T15:30:00.040Z",
				message: {
					role: "toolResult",
					toolCallId: "t-w",
					toolName: "worker",
					isError: false,
					durationMs: 40,
					content: [{ type: "text", text: "ok" }],
				},
			},
			{
				type: "message",
				id: "r-l",
				timestamp: "2026-12-18T15:30:00.090Z",
				message: {
					role: "toolResult",
					toolCallId: "t-l",
					toolName: "agents_md_lint",
					isError: false,
					durationMs: 50,
					content: [{ type: "text", text: "AGENTS.md: no findings" }],
				},
			},
			{
				type: "message",
				id: "r-b",
				timestamp: "2026-12-18T15:30:00.250Z",
				message: {
					role: "toolResult",
					toolCallId: "t-b",
					toolName: "bash",
					isError: false,
					durationMs: 160,
					content: [{ type: "text", text: "M src/styles/global.css\nexit 0" }],
				},
			},
			{
				type: "message",
				id: "r-e",
				timestamp: "2026-12-18T15:30:00.255Z",
				message: {
					role: "toolResult",
					toolCallId: "t-e",
					toolName: "edit",
					isError: false,
					durationMs: 5,
					content: [{ type: "text", text: "ok" }],
				},
			},
		];
		const block = groupTranscriptEntries(entries)[0] as WorklogBlock;

		// Flat layout: peers on one rail, cwd stripped, Bash rendered as branded binary-level CLI chips, FileTypeIcon rendered, friendly worker/lint labels.
		const flat = render(<WorklogGroupView block={block} cwd={cwd} layout="flat" defaultExpanded />);
		expect(flat.container.querySelectorAll("[data-worklog-step]").length).toBe(5);
		expect(flat.container.textContent).toContain("Worker");
		expect(flat.container.textContent).toContain("Lint");
		const gitChip = flat.container.querySelector<HTMLElement>("[data-bash-cli='git']")!;
		expect(gitChip?.textContent).toBe("git");
		expect(gitChip.querySelector("[data-cli-logo='git']")).not.toBeNull();
		expect(flat.container.textContent).not.toContain(`cd ${cwd}`);
		expect(flat.container.textContent).not.toContain("--short");
		expect(flat.container.textContent).toContain("→ 0");
		expect(flat.container.textContent).toContain("5ms");
		expect(flat.container.querySelector("[data-file-icon='html']")).not.toBeNull();
		flat.unmount();

		// Grouped layout: flat rail + bundles the 3 consecutive read-only checks into 1 expandable row with clean binary-level preview.
		const grouped = render(<WorklogGroupView block={block} cwd={cwd} layout="grouped" defaultExpanded />);
		const bundle = grouped.container.querySelector<HTMLElement>("[data-worklog-bundle='check']")!;
		expect(bundle).not.toBeNull();
		expect(bundle.dataset.worklogBundleCount).toBe("3");
		expect(bundle.textContent).toContain("3 checks");
		expect(bundle.textContent).toContain("git");
		expect(bundle.textContent).not.toContain("--short");
		fireEvent.click(bundle.querySelector("button")!);
		expect(bundle.querySelectorAll("[data-worklog-step]").length).toBe(3);
		grouped.unmount();

		// Actions layout: hides thinking notes by default and toggles them inline on click.
		const actions = render(<WorklogGroupView block={block} cwd={cwd} layout="actions" defaultExpanded />);
		expect(actions.container.querySelector("[data-step-kind='thinking']")).toBeNull();
		const toggleBtn = actions.container.querySelector<HTMLButtonElement>("[data-worklog-toggle-thoughts]")!;
		expect(toggleBtn.textContent).toContain("Show thoughts (1)");
		fireEvent.click(toggleBtn);
		expect(actions.container.querySelector("[data-step-kind='thinking']")).not.toBeNull();
		actions.unmount();
	});

	it("opens Read/Edit filenames and single-file edit bundles in Code Editor without expanding rows, renders Bash bundle CLI chips, and never nests buttons", () => {
		const cwd = "/Users/minhuw/Code/tokenzhang.com";
		const opened: MarkdownFileTarget[] = [];
		const onOpenFile = vi.fn((target: MarkdownFileTarget) => opened.push(target));

		const entries: AgentAttachEntry[] = [
			{
				type: "message",
				id: "a-click",
				timestamp: "2026-12-18T16:00:00.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "AGENTS.md", oldText: "a", newText: "b" } },
						{ type: "toolCall", id: "e2", name: "edit", arguments: { path: "AGENTS.md", oldText: "c", newText: "d" } },
						{ type: "toolCall", id: "r1", name: "read", arguments: { path: `${cwd}/src/utils/author.ts`, offset: 12, limit: 8 } },
						{
							type: "toolCall",
							id: "b1",
							name: "bash",
							arguments: { command: `cd ${cwd} && git add src/utils/author.ts && rg -n author src/` },
						},
						{ type: "toolCall", id: "b2", name: "bash", arguments: { command: `cd ${cwd} && git commit -q -m "fix: author"` } },
					],
				},
			},
			{
				type: "message",
				id: "tr-e1",
				timestamp: "2026-12-18T16:00:00.004Z",
				message: {
					role: "toolResult",
					toolCallId: "e1",
					toolName: "edit",
					isError: false,
					durationMs: 4,
					content: [{ type: "text", text: "ok" }],
				},
			},
			{
				type: "message",
				id: "tr-e2",
				timestamp: "2026-12-18T16:00:00.007Z",
				message: {
					role: "toolResult",
					toolCallId: "e2",
					toolName: "edit",
					isError: false,
					durationMs: 3,
					content: [{ type: "text", text: "ok" }],
				},
			},
			{
				type: "message",
				id: "tr-r1",
				timestamp: "2026-12-18T16:00:00.010Z",
				message: {
					role: "toolResult",
					toolCallId: "r1",
					toolName: "read",
					isError: false,
					durationMs: 3,
					content: [{ type: "text", text: "line 12\nline 13" }],
				},
			},
			{
				type: "message",
				id: "tr-b1",
				timestamp: "2026-12-18T16:00:00.110Z",
				message: {
					role: "toolResult",
					toolCallId: "b1",
					toolName: "bash",
					isError: false,
					durationMs: 100,
					content: [{ type: "text", text: "exit 0" }],
				},
			},
			{
				type: "message",
				id: "tr-b2",
				timestamp: "2026-12-18T16:00:00.250Z",
				message: {
					role: "toolResult",
					toolCallId: "b2",
					toolName: "bash",
					isError: false,
					durationMs: 140,
					content: [{ type: "text", text: "exit 0" }],
				},
			},
		];
		const block = groupTranscriptEntries(entries)[0] as WorklogBlock;

		const { container } = render(
			<MarkdownFileOpenerContext.Provider value={onOpenFile}>
				<WorklogGroupView block={block} cwd={cwd} layout="grouped" defaultExpanded />
			</MarkdownFileOpenerContext.Provider>,
		);

		// Never nest <button> inside <button>
		expect(container.querySelectorAll("button button").length).toBe(0);

		// Single-file `2 edits AGENTS.md` bundle: clicking AGENTS.md opens the file without expanding the bundle.
		const editBundle = container.querySelector<HTMLElement>("[data-worklog-bundle='edit']")!;
		const bundleFileBtn = editBundle.querySelector<HTMLButtonElement>("[data-worklog-open-file]")!;
		expect(bundleFileBtn.dataset.worklogOpenFile).toBe(`${cwd}/AGENTS.md`);
		fireEvent.click(bundleFileBtn);
		expect(opened).toEqual([{ path: `${cwd}/AGENTS.md`, isDir: false }]);
		expect(editBundle.querySelectorAll("[data-worklog-step]").length).toBe(0);

		// Clicking the bundle's overlay disclosure trigger expands the inner 2 edit rows.
		fireEvent.click(editBundle.querySelector("button")!);
		expect(editBundle.querySelectorAll("[data-worklog-step]").length).toBe(2);

		// Read row with offset/limit: clicking filename opens with line & endLine without expanding row.
		const readRow = container.querySelector<HTMLElement>("[data-worklog-step='a-click:tool:r1']")!;
		const readFileBtn = readRow.querySelector<HTMLButtonElement>("[data-worklog-open-file]")!;
		fireEvent.click(readFileBtn);
		expect(opened[1]).toEqual({ path: `${cwd}/src/utils/author.ts`, isDir: false, line: 12, endLine: 19 });
		expect(readRow.querySelector("[data-worklog-step-detail]")).toBeNull();

		// Clicking the row trigger expands the Read panel normally.
		fireEvent.click(readRow.querySelector("[data-worklog-step-trigger]")!);
		expect(readRow.querySelector("[data-worklog-step-detail]")?.textContent).toContain("line 12");

		// Bundled `2 commands` Bash row deduplicates binary names (`git` + `rg`): branded logo on `git`, hashed color tone on `rg`.
		const bashBundle = container.querySelector<HTMLElement>("[data-worklog-bundle='bash']")!;
		const bashChips = [...bashBundle.querySelectorAll<HTMLElement>("[data-bash-cli]")];
		expect(bashChips.map((el) => el.textContent)).toEqual(["git", "rg"]);
		expect(bashChips[0]?.querySelector("[data-cli-logo='git']")).not.toBeNull();
		expect(bashChips[0]?.dataset.cliTone).toBeUndefined();
		expect(bashChips[1]?.querySelector("[data-cli-logo]")).toBeNull();
		expect(bashChips[1]?.dataset.cliTone).toBeTruthy();
		expect(bashBundle.textContent).toContain("→ 0");
		expect(bashBundle.textContent).not.toContain("-q -m");
	});

	it("renders Direction A thinking rows (no truncated prose prefix, optional explicit heading) and clearly separates MCP calls from local tools", () => {
		expect(extractThinkingHeading("Plain paragraph without any heading.")).toBeUndefined();
		expect(extractThinkingHeading("**Check global.css diff**\nDetails follow.")).toBe("Check global.css diff");
		expect(extractThinkingHeading("### Plan\n1. Do the thing")).toBe("Plan");

		const entries: AgentAttachEntry[] = [
			{
				type: "message",
				id: "a-mcp",
				timestamp: "2026-12-18T17:00:00.000Z",
				message: {
					role: "assistant",
					thinkingDurationMs: 840,
					content: [
						{ type: "thinking", thinking: "Plain reasoning text that should not appear truncated on the collapsed row." },
						{ type: "thinking", thinking: "**Inspect PR & ticket**\nLooking up GitHub PR #42 and Linear ticket." },
						{ type: "toolCall", id: "m1", name: "mcp__github__list_prs", arguments: { repo: "minhuw/pika" } },
						{ type: "toolCall", id: "m2", name: "mcp__linear__create_issue", arguments: { title: "Fix MCP visibility" } },
						{ type: "toolCall", id: "r1", name: "read", arguments: { path: "README.md" } },
						{ type: "toolCall", id: "m3", name: "mcp__exa__web_search_exa", arguments: { query: "unbash ast" } },
						{ type: "toolCall", id: "m4", name: "mcp__custom_api__lookup", arguments: { id: "42" } },
					],
				},
			},
			{
				type: "message",
				id: "tr-m1",
				timestamp: "2026-12-18T17:00:00.180Z",
				message: {
					role: "toolResult",
					toolCallId: "m1",
					toolName: "mcp__github__list_prs",
					isError: false,
					durationMs: 180,
					content: [{ type: "text", text: "#42" }],
				},
			},
			{
				type: "message",
				id: "tr-m2",
				timestamp: "2026-12-18T17:00:00.420Z",
				message: {
					role: "toolResult",
					toolCallId: "m2",
					toolName: "mcp__linear__create_issue",
					isError: false,
					durationMs: 240,
					content: [{ type: "text", text: "WEB-108" }],
				},
			},
			{
				type: "message",
				id: "tr-r1",
				timestamp: "2026-12-18T17:00:00.425Z",
				message: {
					role: "toolResult",
					toolCallId: "r1",
					toolName: "read",
					isError: false,
					durationMs: 5,
					content: [{ type: "text", text: "# Pika" }],
				},
			},
			{
				type: "message",
				id: "tr-m3",
				timestamp: "2026-12-18T17:00:00.745Z",
				message: {
					role: "toolResult",
					toolCallId: "m3",
					toolName: "mcp__exa__web_search_exa",
					isError: false,
					durationMs: 320,
					content: [{ type: "text", text: "3 hits" }],
				},
			},
			{
				type: "message",
				id: "tr-m4",
				timestamp: "2026-12-18T17:00:00.845Z",
				message: {
					role: "toolResult",
					toolCallId: "m4",
					toolName: "mcp__custom_api__lookup",
					isError: false,
					durationMs: 100,
					content: [{ type: "text", text: "ok" }],
				},
			},
		];
		const block = groupTranscriptEntries(entries)[0] as WorklogBlock;
		expect(block.mcpCount).toBe(4);

		const { container } = render(<WorklogGroupView block={block} layout="grouped" defaultExpanded />);

		// Summary distinguishes local tools and MCP count.
		const summary = container.querySelector<HTMLElement>("[data-worklog-summary]")!;
		expect(summary.querySelector("[data-worklog-tools-summary]")?.textContent).toBe("1 tool");
		expect(summary.querySelector("[data-worklog-mcp-summary]")?.textContent).toContain("4 MCP");

		// Thinking rows: plain reasoning hides truncated prose; explicit bold heading is shown cleanly.
		const thinkingRows = [...container.querySelectorAll<HTMLElement>("[data-step-kind='thinking']")];
		expect(thinkingRows).toHaveLength(2);
		expect(thinkingRows[0]?.textContent).toContain("Thought");
		expect(thinkingRows[0]?.textContent).not.toContain("Plain reasoning text");
		expect(thinkingRows[0]?.querySelector("[data-thinking-heading]")).toBeNull();
		expect(thinkingRows[1]?.querySelector("[data-thinking-heading]")?.textContent).toBe("Inspect PR & ticket");

		// Consecutive MCP calls bundle with branded server chips and canonical product names (`GitHub`, `Linear`).
		const mcpBundles = [...container.querySelectorAll<HTMLElement>("[data-worklog-bundle='mcp']")];
		expect(mcpBundles).toHaveLength(2);
		const firstBundle = mcpBundles[0]!;
		expect(firstBundle.textContent).toContain("2 MCP calls");
		const ghChip = firstBundle.querySelector<HTMLElement>("[data-mcp-server-chip='github']")!;
		expect(ghChip.querySelector("[data-cli-logo='github']")).not.toBeNull();
		expect(ghChip.textContent).toBe("GitHub");
		const linearChip = firstBundle.querySelector<HTMLElement>("[data-mcp-server-chip='linear']")!;
		expect(linearChip.querySelector("[data-cli-logo='linear']")).not.toBeNull();
		expect(linearChip.textContent).toBe("Linear");

		// Second MCP bundle: known branded `Exa` + unknown custom MCP server (`custom_api`) falling back to hashed tone.
		const secondBundle = mcpBundles[1]!;
		const exaChip = secondBundle.querySelector<HTMLElement>("[data-mcp-server-chip='exa']")!;
		expect(exaChip.querySelector("[data-cli-logo='exa']")).not.toBeNull();
		expect(exaChip.textContent).toBe("Exa");
		const customChip = secondBundle.querySelector<HTMLElement>("[data-mcp-server-chip='custom_api']")!;
		expect(customChip.querySelector("[data-cli-logo]")).toBeNull();
		expect(customChip.dataset.cliTone).toBeTruthy();
		expect(customChip.textContent).toBe("custom_api");
		fireEvent.click(secondBundle.querySelector("button")!);
		const exaRow = secondBundle.querySelector<HTMLElement>("[data-worklog-step='a-mcp:tool:m3']")!;
		expect(exaRow.dataset.stepCategory).toBe("mcp");
		expect(exaRow.dataset.mcpServer).toBe("exa");
		expect(exaRow.textContent).toContain("MCP");
		expect(exaRow.textContent).toContain("web_search_exa");
		expect(exaRow.textContent).not.toContain("mcp__exa__");
	});

	it("summarizes and renders document_* tool calls cleanly in non-docked WorklogGroupView without raw doc IDs", () => {
		const docId = "doc_cXfL1iNUSPXVh0001";
		expect(summarizeToolCall("document_output", { documentId: docId })).toEqual({ verb: "Checked document output", summary: "" });
		expect(summarizeToolCall("document_links", { documentId: docId, depth: 2 })).toEqual({ verb: "Read document links", summary: "" });
		expect(summarizeToolCall("document_picture", { documentId: docId })).toEqual({ verb: "Viewed document", summary: "" });
		expect(summarizeToolCall("document_picture", { documentId: docId, address: "slide-3" })).toEqual({
			verb: "Viewed document",
			summary: "slide-3",
		});
		expect(summarizeToolCall("document_script", { documentId: docId, script: "return 1;" })).toEqual({
			verb: "Updated document",
			summary: "",
		});
		expect(summarizeToolCall("document_script", { documentId: docId, script: "return 1;", summary: "Fix table column" })).toEqual({
			verb: "Updated document",
			summary: "Fix table column",
		});

		const entries: AgentAttachEntry[] = [
			{
				type: "message",
				id: "a-doc-wl",
				timestamp: "2026-12-30T10:00:00.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "t-out", name: "document_output", arguments: { documentId: docId } },
						{ type: "toolCall", id: "t-pic", name: "document_picture", arguments: { documentId: docId } },
						{ type: "toolCall", id: "t-scr", name: "document_script", arguments: { documentId: docId, script: "return 1;" } },
					],
				},
			},
			{
				type: "message",
				id: "r-out",
				timestamp: "2026-12-30T10:00:00.050Z",
				message: {
					role: "toolResult",
					toolCallId: "t-out",
					toolName: "document_output",
					isError: false,
					durationMs: 50,
					content: [{ type: "text", text: "It compiled." }],
				},
			},
			{
				type: "message",
				id: "r-pic",
				timestamp: "2026-12-30T10:00:00.120Z",
				message: {
					role: "toolResult",
					toolCallId: "t-pic",
					toolName: "document_picture",
					isError: false,
					durationMs: 70,
					content: [{ type: "text", text: "Slide 1, 1280×720 pixels" }],
				},
			},
			{
				type: "message",
				id: "r-scr",
				timestamp: "2026-12-30T10:00:00.200Z",
				message: {
					role: "toolResult",
					toolCallId: "t-scr",
					toolName: "document_script",
					isError: false,
					durationMs: 80,
					content: [{ type: "text", text: "ok" }],
				},
			},
		];
		const block = groupTranscriptEntries(entries)[0] as WorklogBlock;
		const { container } = render(<WorklogGroupView block={block} layout="flat" defaultExpanded />);
		expect(container.textContent).toContain("Checked document output");
		expect(container.textContent).toContain("Viewed document");
		expect(container.textContent).toContain("Updated document");
		expect(container.textContent).not.toContain(docId);
		expect(container.textContent).not.toContain("document_output");
		expect(container.textContent).not.toContain("document_picture");
		expect(container.textContent).not.toContain("document_script");
	});
});
