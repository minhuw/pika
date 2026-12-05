import { fireEvent, render, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ToolCall, ToolResultMessage } from "../src/lib/types";
import type { AgentAttachEntry } from "../src/nodes/contract";
import { groupTranscriptEntries, WorklogGroupView, type WorklogBlock } from "../src/nodes/workspace/WorklogGroup";
import { ToolView } from "../src/session/TimelineItemView";
import { findToolRenderer } from "../src/session/tools/registry";
import { toolCall, toolResultMessage } from "./support/fixtures";
import { renderInSession } from "./support/render";

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
	return toolCall(id, name, args) as ToolCall;
}

function result(...args: Parameters<typeof toolResultMessage>): ToolResultMessage {
	return toolResultMessage(...args).message as ToolResultMessage;
}

function worklogFromToolCall(
	name: string,
	args: Record<string, unknown>,
	output: string,
	opts: { isError?: boolean; details?: unknown; durationMs?: number } = {},
): WorklogBlock {
	const entries: AgentAttachEntry[] = [
		{
			type: "message",
			id: "a-1",
			timestamp: "2026-12-05T10:00:00.000Z",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc-1", name, arguments: args }],
			},
		},
		{
			type: "message",
			id: "tr-1",
			timestamp: "2026-12-05T10:00:00.120Z",
			message: {
				role: "toolResult",
				toolCallId: "tc-1",
				toolName: name,
				isError: opts.isError ?? false,
				...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
				...(opts.details !== undefined ? { details: opts.details } : {}),
				content: [{ type: "text", text: output }],
			},
		},
	];
	const grouped = groupTranscriptEntries(entries);
	const block = grouped[0];
	if (!block || block.kind !== "worklog") throw new Error("expected worklog block");
	return block;
}

describe("Pika extension tool registry", () => {
	it.each([
		["ffgrep", "fff"],
		["fffind", "fff"],
		["multi_grep", "fff"],
		["fff-multi-grep", "fff"],
		["relay_send", "relay"],
		["relay_room", "relay"],
		["relay_post", "relay"],
		["relay_read", "relay"],
		["relay_join", "relay"],
		["relay_leave", "relay"],
		["relay_list", "relay"],
		["relay_status", "relay"],
		["memory_read", "memory"],
		["memory_save", "memory"],
		["memory_search", "memory"],
		["memory_forget", "memory"],
		["recall_search", "recall"],
		["recall_read", "recall"],
		["recall_herder", "recall"],
		["herder_run", "herder"],
		["herder_step", "herder"],
		["herder_workflow", "herder"],
		["herder_integrate", "herder"],
		["herder_check", "herder"],
		["herder_verify", "herder"],
		["herder_deliver", "herder"],
		["council", "council"],
		["process_start", "process"],
		["process_list", "process"],
		["process_logs", "process"],
		["process_stop", "process"],
		["process_restart", "process"],
		["process_wait", "process"],
		["agent_browser", "browser"],
		["agent_desktop", "desktop"],
		["goal_update", "goal"],
		["scratch", "scratch"],
		["scratch_create", "scratch"],
		["selfdrive_task", "selfdrive"],
		["selfdrive_next", "selfdrive"],
		["swarm_board", "swarm-board"],
	])("maps %s to custom renderer %s", (toolName, expectedId) => {
		expect(findToolRenderer(toolName).id).toBe(expectedId);
	});
});

describe("Unified extension tool renderers in Archive (ToolView) and Agent View (WorklogGroupView)", () => {
	it("ffgrep: renders pattern, scope, hit count, and hairline match rows in Archive & Agent View", () => {
		const args = { pattern: "refreshing", path: "packages/protocol/src" };
		const output = [
			"packages/protocol/src/auth.ts:14: private refreshing: Promise<void> | null = null;",
			"packages/protocol/src/auth.ts:28: if (this.refreshing) return this.refreshing;",
			"packages/protocol/src/auth.ts:44: this.refreshing = null;",
		].join("\n");

		// Archive ToolView
		const archive = renderInSession(
			<ToolView call={call("c-fff", "ffgrep", args)} result={result("c-fff", "ffgrep", output)} />,
		);
		const archiveNode = archive.container.querySelector<HTMLElement>("[data-tool='fff']")!;
		expect(archiveNode.querySelector("[data-extension-tool='fff']")).not.toBeNull();
		expect(archiveNode.querySelectorAll("[data-fff-hit]")).toHaveLength(3);
		expect(within(archiveNode).getByText("3 hits")).toBeTruthy();
		expect(archiveNode.textContent).not.toContain("·");

		// Agent View WorklogGroupView
		const block = worklogFromToolCall("ffgrep", args, output, { durationMs: 18 });
		const agent = render(<WorklogGroupView block={block} />);
		fireEvent.click(agent.container.querySelector("[data-worklog-summary]")!);
		const stepRow = agent.container.querySelector<HTMLElement>("[data-tool='fff']")!;
		expect(stepRow.textContent).toContain("ffgrep");
		expect(stepRow.textContent).toContain('"refreshing" in packages/protocol/src');
		expect(stepRow.textContent).toContain("3 hits");
		expect(stepRow.textContent).toContain("18ms");

		// Expanding step renders the exact same FffSearchTool component (not raw JSON!)
		fireEvent.click(stepRow.querySelector("[data-worklog-step-trigger]")!);
		expect(stepRow.querySelector("[data-extension-tool='fff']")).not.toBeNull();
		expect(stepRow.querySelectorAll("[data-fff-hit]")).toHaveLength(3);
		expect(stepRow.querySelector('pre[data-language="json"]')).toBeNull();
	});

	it("relay_send / relay_room: renders #room in blue, message body, and delivery status in Archive & Agent View", () => {
		const args = { room: "ws-auth", mentions: ["qa-verifier"], text: "Refresh lock landed, ready for check." };
		const details = { status: "delivered", room: "ws-auth" };

		const archive = renderInSession(
			<ToolView
				call={call("c-rel", "relay_send", args)}
				result={result("c-rel", "relay_send", "Delivered to #ws-auth", { details })}
			/>,
		);
		const archiveNode = archive.container.querySelector<HTMLElement>("[data-tool='relay']")!;
		expect(archiveNode.querySelector("[data-extension-tool='relay']")).not.toBeNull();
		expect(archiveNode.querySelector("[data-relay-body]")?.textContent).toBe("Refresh lock landed, ready for check.");
		expect(within(archiveNode).getByText("delivered")).toBeTruthy();
		expect(archiveNode.textContent).toContain("#ws-auth");

		const block = worklogFromToolCall("relay_send", args, "Delivered to #ws-auth", { details, durationMs: 310 });
		const agent = render(<WorklogGroupView block={block} />);
		fireEvent.click(agent.container.querySelector("[data-worklog-summary]")!);
		const stepRow = agent.container.querySelector<HTMLElement>("[data-tool='relay']")!;
		expect(stepRow.textContent).toContain("Relay");
		expect(stepRow.textContent).toContain("#ws-auth");
		expect(stepRow.textContent).toContain("delivered");
		expect(stepRow.textContent).toContain("310ms");

		fireEvent.click(stepRow.querySelector("[data-worklog-step-trigger]")!);
		expect(stepRow.querySelector("[data-extension-tool='relay']")).not.toBeNull();
		expect(stepRow.querySelector("[data-relay-body]")?.textContent).toBe("Refresh lock landed, ready for check.");
	});

	it("memory_save & memory_search: renders title, scope, tier, and revision cleanly in Archive & Agent View", () => {
		const saveArgs = {
			scope: "project",
			category: "project",
			tier: "pinned",
			expectedRevision: 0,
			title: "Keep pika module last in manifest",
			hook: "Whenever modifying packages/agent-modules/manifest.ts",
			body: "Keep `packages/agent-modules/pika/index.ts` strictly last.",
		};
		const saveDetails = { note: { id: "n1", revision: 2, scope: { kind: "project", label: "pika" } } };

		const archive = renderInSession(
			<ToolView
				call={call("c-mem", "memory_save", saveArgs)}
				result={result("c-mem", "memory_save", "Saved rev 2", { details: saveDetails })}
			/>,
		);
		const archiveNode = archive.container.querySelector<HTMLElement>("[data-tool='memory']")!;
		expect(archiveNode.querySelector("[data-extension-tool='memory']")).not.toBeNull();
		expect(archiveNode.textContent).toContain("Keep pika module last in manifest");
		expect(archiveNode.textContent).toContain("rev 2");

		const block = worklogFromToolCall("memory_search", { query: "manifest", scope: "project" }, "Found 1 note", {
			details: { noteIds: ["n1"], total: 1 },
			durationMs: 42,
		});
		const agent = render(<WorklogGroupView block={block} />);
		fireEvent.click(agent.container.querySelector("[data-worklog-summary]")!);
		const stepRow = agent.container.querySelector<HTMLElement>("[data-tool='memory']")!;
		expect(stepRow.textContent).toContain("Memory search");
		expect(stepRow.textContent).toContain("1 note");
		expect(stepRow.textContent).toContain("42ms");
		fireEvent.click(stepRow.querySelector("[data-worklog-step-trigger]")!);
		expect(stepRow.querySelector("[data-extension-tool='memory']")).not.toBeNull();
	});

	it("herder_step & council & process_start: render custom flat views in Archive & Agent View", () => {
		// Herder
		const herderArchive = renderInSession(
			<ToolView
				call={call("c-h", "herder_step", { role: "verifier", task: "T2", prompt: "Verify protocol tests" })}
				result={result("c-h", "herder_step", "All checks green", { details: { status: "passed" } })}
			/>,
		);
		expect(herderArchive.container.querySelector("[data-extension-tool='herder']")).not.toBeNull();
		expect(herderArchive.container.textContent).toContain("Verify protocol tests");

		// Council
		const councilBlock = worklogFromToolCall(
			"council",
			{ topic: "Cache invalidation strategy for model catalog", rounds: 2, paths: ["crates/pika-core/src/model_catalog.rs"] },
			"Council convened with Caspar, Melchior, Balthasar",
			{ durationMs: 410 },
		);
		const councilAgent = render(<WorklogGroupView block={councilBlock} />);
		fireEvent.click(councilAgent.container.querySelector("[data-worklog-summary]")!);
		const councilRow = councilAgent.container.querySelector<HTMLElement>("[data-tool='council']")!;
		expect(councilRow.textContent).toContain("Council");
		expect(councilRow.textContent).toContain("3 advisors 2r");
		expect(councilRow.textContent).toContain("410ms");
		fireEvent.click(councilRow.querySelector("[data-worklog-step-trigger]")!);
		expect(councilRow.querySelector("[data-extension-tool='council']")).not.toBeNull();
		expect(councilRow.textContent).toContain("Caspar, Melchior, Balthasar");

		// Processes
		const procBlock = worklogFromToolCall(
			"process_start",
			{ name: "web-dev", command: "pnpm --filter @pika/web dev", kind: "service" },
			"Started web-dev on http://127.0.0.1:5173",
			{ details: { process: { name: "web-dev", status: "ready", pid: 9912, urls: ["http://127.0.0.1:5173"] } }, durationMs: 95 },
		);
		const procAgent = render(<WorklogGroupView block={procBlock} />);
		fireEvent.click(procAgent.container.querySelector("[data-worklog-summary]")!);
		const procRow = procAgent.container.querySelector<HTMLElement>("[data-tool='process']")!;
		expect(procRow.textContent).toContain("Process start");
		expect(procRow.textContent).toContain("ready");
		expect(procRow.textContent).toContain("95ms");
		fireEvent.click(procRow.querySelector("[data-worklog-step-trigger]")!);
		expect(procRow.querySelector("[data-extension-tool='process']")).not.toBeNull();
		expect(procRow.textContent).toContain("9912");
		expect(procRow.textContent).toContain("http://127.0.0.1:5173");
	});

	it("renders shared EditTool unified diff inside WorklogGroupView instead of raw JSON", () => {
		const editBlock = worklogFromToolCall(
			"edit",
			{
				path: "packages/protocol/src/auth.ts",
				oldText: "const pending = await load();\nthis.refreshing = pending;",
				newText: "const pending = load();\nthis.refreshing = pending;\nawait pending;",
			},
			"Replaced 1 block",
			{ durationMs: 62 },
		);
		const { container } = render(<WorklogGroupView block={editBlock} />);
		const summary = container.querySelector("[data-worklog-summary]")!;
		expect(summary.textContent).toContain("1 tool (62ms)");
		expect(summary.querySelector("[data-worklog-diff]")?.textContent).toContain("+2");
		expect(summary.querySelector("[data-worklog-diff]")?.textContent).toContain("-1");

		fireEvent.click(summary);
		const stepRow = container.querySelector<HTMLElement>("[data-tool='edit']")!;
		expect(stepRow.textContent).toContain("Edit");
		expect(stepRow.textContent).toContain("packages/protocol/src/auth.ts");
		expect(stepRow.textContent).toContain("62ms");

		fireEvent.click(stepRow.querySelector("[data-worklog-step-trigger]")!);
		expect(stepRow.querySelector("[data-diff]")).not.toBeNull();
		expect(stepRow.querySelector('pre[data-language="json"]')).toBeNull();
	});
});
