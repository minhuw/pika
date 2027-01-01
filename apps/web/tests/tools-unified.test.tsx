import { fireEvent, render, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ToolCall, ToolResultMessage } from "../src/lib/types";
import type { AgentAttachEntry } from "../src/nodes/contract";
import { groupTranscriptEntries, type WorklogBlock, WorklogGroupView } from "../src/nodes/workspace/WorklogGroup";
import { ToolView } from "../src/session/TimelineItemView";
import { findToolRenderer } from "../src/session/tools/registry";
import { toolCall, toolResultMessage } from "./support/fixtures";
import { renderInSession } from "./support/render";

type ToolOpts = { isError?: boolean; details?: unknown; durationMs?: number };

function worklogFromToolCall(name: string, args: Record<string, unknown>, output: string, opts: ToolOpts = {}): WorklogBlock {
	const entries: AgentAttachEntry[] = [
		{
			type: "message",
			id: "a-1",
			timestamp: "2026-12-05T10:00:00.000Z",
			message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name, arguments: args }] },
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
	const block = groupTranscriptEntries(entries)[0];
	if (block?.kind !== "worklog") throw new Error("expected worklog block");
	return block;
}

const expectText = (node: Element, ...parts: string[]) => parts.forEach((p) => expect(node.textContent).toContain(p));

function renderArchive(toolId: string, name: string, args: Record<string, unknown>, output: string, opts?: ToolOpts): HTMLElement {
	const { container } = renderInSession(
		<ToolView
			call={toolCall("c", name, args) as ToolCall}
			result={toolResultMessage("c", name, output, opts).message as ToolResultMessage}
		/>,
	);
	const node = container.querySelector<HTMLElement>(`[data-tool='${toolId}']`)!;
	expect(node.querySelector(`[data-extension-tool='${toolId}']`)).not.toBeNull();
	return node;
}

function openWorklog(toolId: string, name: string, args: Record<string, unknown>, output: string, opts?: ToolOpts) {
	const { container } = render(<WorklogGroupView block={worklogFromToolCall(name, args, output, opts)} />);
	const summary = container.querySelector<HTMLElement>("[data-worklog-summary]")!;
	const open = (rowTexts: string[]) => {
		fireEvent.click(summary);
		const row = container.querySelector<HTMLElement>(`[data-tool='${toolId}']`)!;
		expectText(row, ...rowTexts);
		return row;
	};
	const expand = (row: HTMLElement, expectExt = true) => {
		fireEvent.click(row.querySelector("[data-worklog-step-trigger]")!);
		if (expectExt) expect(row.querySelector(`[data-extension-tool='${toolId}']`)).not.toBeNull();
		return row;
	};
	return { summary, open, expand };
}

const REGISTRY_CASES: [string, string][] = (
	[
		["fff", ["ffgrep", "fffind", "multi_grep", "fff-multi-grep"]],
		["relay", ["relay_send", "relay_room", "relay_post", "relay_read", "relay_join", "relay_leave", "relay_list", "relay_status"]],
		["memory", ["memory_read", "memory_save", "memory_search", "memory_forget"]],
		["recall", ["recall_search", "recall_read", "recall_herder"]],
		["herder", ["herder_run", "herder_step", "herder_workflow", "herder_integrate", "herder_check", "herder_verify", "herder_deliver"]],
		["process", ["process_start", "process_list", "process_logs", "process_stop", "process_restart", "process_wait"]],
		["scratch", ["scratch", "scratch_create"]],
		["council", ["council"]],
		["browser", ["agent_browser"]],
		["desktop", ["agent_desktop"]],
		["goal", ["goal_update"]],
		["swarm-board", ["swarm_board"]],
		[
			"document",
			[
				"document_list",
				"document_create",
				"document_read",
				"document_links",
				"document_picture",
				"document_script",
				"document_edit",
				"document_output",
				"document_comments",
				"document_reply",
				"document_upload",
			],
		],
	] as const
).flatMap(([id, names]) => names.map((name): [string, string] => [name, id]));

describe("Pika extension tool registry", () => {
	it.each(REGISTRY_CASES)("maps %s to custom renderer %s", (toolName, expectedId) =>
		expect(findToolRenderer(toolName).id).toBe(expectedId),
	);
	it("falls through retired selfdrive tools to generic rendering", () => {
		expect(findToolRenderer("selfdrive_task").id).toBe("generic");
		expect(findToolRenderer("selfdrive_next").id).toBe("generic");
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
		const archiveNode = renderArchive("fff", "ffgrep", args, output);
		expect(archiveNode.querySelectorAll("[data-fff-hit]")).toHaveLength(3);
		expect(within(archiveNode).getByText("3 hits")).toBeTruthy();
		expect(archiveNode.textContent).not.toContain("·");

		const wl = openWorklog("fff", "ffgrep", args, output, { durationMs: 18 });
		const row = wl.expand(wl.open(["ffgrep", '"refreshing" in packages/protocol/src', "3 hits", "18ms"]));
		expect(row.querySelectorAll("[data-fff-hit]")).toHaveLength(3);
		expect(row.querySelector('pre[data-language="json"]')).toBeNull();
	});

	it("relay_send / relay_room: renders #room in blue, message body, and delivery status in Archive & Agent View", () => {
		const args = { room: "ws-auth", mentions: ["qa-verifier"], text: "Refresh lock landed, ready for check." };
		const details = { status: "delivered", room: "ws-auth" };
		const archiveNode = renderArchive("relay", "relay_send", args, "Delivered to #ws-auth", { details });
		expect(archiveNode.querySelector("[data-relay-body]")?.textContent).toBe(args.text);
		expect(within(archiveNode).getByText("delivered")).toBeTruthy();
		expect(archiveNode.textContent).toContain("#ws-auth");

		const wl = openWorklog("relay", "relay_send", args, "Delivered to #ws-auth", { details, durationMs: 310 });
		const row = wl.expand(wl.open(["Relay", "#ws-auth", "delivered", "310ms"]));
		expect(row.querySelector("[data-relay-body]")?.textContent).toBe(args.text);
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
		expectText(
			renderArchive("memory", "memory_save", saveArgs, "Saved rev 2", {
				details: { note: { id: "n1", revision: 2, scope: { kind: "project", label: "pika" } } },
			}),
			"Keep pika module last in manifest",
			"rev 2",
		);
		const wl = openWorklog("memory", "memory_search", { query: "manifest", scope: "project" }, "Found 1 note", {
			details: { noteIds: ["n1"], total: 1 },
			durationMs: 42,
		});
		wl.expand(wl.open(["Memory search", "1 note", "42ms"]));
	});

	it("herder_step & council & process_start: render custom flat views in Archive & Agent View", () => {
		expectText(
			renderArchive("herder", "herder_step", { role: "verifier", task: "T2", prompt: "Verify protocol tests" }, "All checks green", {
				details: { status: "passed" },
			}),
			"Verify protocol tests",
		);

		const council = openWorklog(
			"council",
			"council",
			{ topic: "Cache invalidation strategy for model catalog", rounds: 2, paths: ["crates/pika-core/src/model_catalog.rs"] },
			"Council convened with Caspar, Melchior, Balthasar",
			{ durationMs: 410 },
		);
		expectText(council.expand(council.open(["Council", "3 advisors 2r", "410ms"])), "Caspar, Melchior, Balthasar");

		const proc = openWorklog(
			"process",
			"process_start",
			{ name: "web-dev", command: "pnpm --filter @pika/web dev", kind: "service" },
			"Started web-dev on http://127.0.0.1:5173",
			{
				details: { process: { name: "web-dev", status: "ready", pid: 9912, urls: ["http://127.0.0.1:5173"] } },
				durationMs: 95,
			},
		);
		expectText(proc.expand(proc.open(["Process start", "ready", "95ms"])), "9912", "http://127.0.0.1:5173");
	});

	it("renders shared EditTool unified diff inside WorklogGroupView instead of raw JSON", () => {
		const wl = openWorklog(
			"edit",
			"edit",
			{
				path: "packages/protocol/src/auth.ts",
				oldText: "const pending = await load();\nthis.refreshing = pending;",
				newText: "const pending = load();\nthis.refreshing = pending;\nawait pending;",
			},
			"Replaced 1 block",
			{ durationMs: 62 },
		);
		expect(wl.summary.textContent).toContain("1 tool (62ms)");
		expectText(wl.summary.querySelector<HTMLElement>("[data-worklog-diff]")!, "+2", "-1");
		const row = wl.expand(wl.open(["Edit", "packages/protocol/src/auth.ts", "62ms"]), false);
		expect(row.querySelector("[data-diff]")).not.toBeNull();
		expect(row.querySelector('pre[data-language="json"]')).toBeNull();
	});

	it("document_output, document_links, document_picture, and document_script render clean labels in WorklogGroupView and Archive without raw doc IDs", () => {
		const docId = "doc_cXfL1iNUSPXVh9999";

		const outWl = openWorklog("document", "document_output", { documentId: docId }, "It compiled (tectonic).", { durationMs: 45 });
		const outRow = outWl.open(["Checked document output", "45ms"]);
		expect(outRow.textContent).not.toContain("document_output");
		expect(outRow.textContent).not.toContain(docId);

		const linksWl = openWorklog("document", "document_links", { documentId: docId, depth: 2 }, "No links and no tags.", { durationMs: 30 });
		const linksRow = linksWl.open(["Read document links", "30ms"]);
		expect(linksRow.textContent).not.toContain("document_links");
		expect(linksRow.textContent).not.toContain(docId);

		const picWl = openWorklog("document", "document_picture", { documentId: docId, address: "slide-2" }, "Slide 2, 1280×720 pixels", {
			durationMs: 80,
		});
		const picRow = picWl.open(["Viewed document", "slide-2", "80ms"]);
		expect(picRow.textContent).not.toContain("document_picture");
		expect(picRow.textContent).not.toContain(docId);

		const scrWl = openWorklog(
			"document",
			"document_script",
			{ documentId: docId, script: "doc.slides[0].title = 'Hi'", summary: "Update cover title" },
			"ok",
			{ durationMs: 65 },
		);
		const scrRow = scrWl.open(["Updated document", "Update cover title", "65ms"]);
		expect(scrRow.textContent).not.toContain("document_script");
		expect(scrRow.textContent).not.toContain(docId);

		// Archive ToolView header summary also avoids leaking raw doc IDs when collapsed.
		const { container } = renderInSession(
			<ToolView
				call={toolCall("c-doc", "document_output", { documentId: docId }) as ToolCall}
				result={toolResultMessage("c-doc", "document_output", "It compiled.").message as ToolResultMessage}
				defaultOpen={false}
			/>,
		);
		const trigger = container.querySelector<HTMLElement>("[data-tool='document'] button")!;
		expect(trigger.textContent).not.toContain(docId);
	});
});
