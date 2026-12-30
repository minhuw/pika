import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntryRecord } from "../src/nodes/contract";
import { extractRunReceipt, groupTranscriptIntoRuns, RunCheckpointFooter, RunReceiptBar } from "../src/nodes/workspace/RunTimeline";
import { groupTranscriptEntries } from "../src/nodes/workspace/WorklogGroup";

afterEach(() => cleanup());

const CWD = "/Users/minhuw/Code/demo";

function makeFixtureEntries(): SessionEntryRecord[] {
	return [
		{
			type: "message",
			id: "u1",
			timestamp: "2026-12-20T10:00:00.000Z",
			message: { role: "user", content: [{ type: "text", text: "Explain global.css" }] },
		},
		{
			type: "message",
			id: "a1-tools",
			timestamp: "2026-12-20T10:00:01.000Z",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc-r1", name: "read", arguments: { path: `${CWD}/src/global.css` } }],
			},
		},
		{
			type: "message",
			id: "tr1",
			timestamp: "2026-12-20T10:00:01.020Z",
			message: {
				role: "toolResult",
				toolCallId: "tc-r1",
				toolName: "read",
				isError: false,
				durationMs: 20,
				content: [{ type: "text", text: "body {}" }],
			},
		},
		{
			type: "message",
			id: "a1-final",
			timestamp: "2026-12-20T10:00:02.000Z",
			message: { role: "assistant", content: [{ type: "text", text: "It sets sticky top bar." }] },
		},
		{
			type: "message",
			id: "u2",
			timestamp: "2026-12-20T10:01:00.000Z",
			message: { role: "user", content: [{ type: "text", text: "Fix and commit" }] },
		},
		{
			type: "message",
			id: "a2-tools",
			timestamp: "2026-12-20T10:01:02.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc-w1", name: "worker", arguments: { action: "spawn", description: "audit" } },
					{
						type: "toolCall",
						id: "tc-e1",
						name: "edit",
						arguments: { path: `${CWD}/src/app.ts`, oldText: "const a = 1;", newText: "const a = 2;\nconst b = 3;" },
					},
					{ type: "toolCall", id: "tc-t1", name: "bash", arguments: { command: "pnpm test" } },
				],
			},
		},
		{
			type: "message",
			id: "tr-w1",
			timestamp: "2026-12-20T10:01:03.000Z",
			message: {
				role: "toolResult",
				toolCallId: "tc-w1",
				toolName: "worker",
				isError: false,
				durationMs: 100,
				content: [{ type: "text", text: "done" }],
			},
		},
		{
			type: "message",
			id: "tr-e1",
			timestamp: "2026-12-20T10:01:03.010Z",
			message: {
				role: "toolResult",
				toolCallId: "tc-e1",
				toolName: "edit",
				isError: false,
				durationMs: 10,
				content: [{ type: "text", text: "ok" }],
			},
		},
		{
			type: "message",
			id: "tr-t1",
			timestamp: "2026-12-20T10:01:05.010Z",
			message: {
				role: "toolResult",
				toolCallId: "tc-t1",
				toolName: "bash",
				isError: true,
				durationMs: 2_000,
				content: [{ type: "text", text: "1 test failed" }],
			},
		},
		{
			type: "message",
			id: "a2-final",
			timestamp: "2026-12-20T10:01:06.000Z",
			message: { role: "assistant", content: [{ type: "text", text: "Edited app.ts; 1 test failed." }] },
		},
	];
}

describe("RunTimeline grouping, schema-grounded receipt derivation, and checkpoint footer", () => {
	it("groups transcript items into atomic runs and derives only typed mechanical facts", () => {
		const grouped = groupTranscriptEntries(makeFixtureEntries());
		const runs = groupTranscriptIntoRuns(grouped);

		expect(runs).toHaveLength(2);
		expect(runs[0]!.index).toBe(1);
		expect(runs[0]!.directive?.text).toBe("Explain global.css");
		expect(runs[0]!.copyText).toBe("It sets sticky top bar.");
		expect(runs[0]!.checkpointEntryId).toBe("a1-final");

		const qaReceipt = extractRunReceipt(runs[0]!.worklogs, CWD);
		expect(qaReceipt.hasDeliverables).toBe(false);

		const engReceipt = extractRunReceipt(runs[1]!.worklogs, CWD);
		expect(engReceipt).toEqual({
			files: [{ path: `${CWD}/src/app.ts`, displayPath: "src/app.ts", basename: "app.ts", added: 2, removed: 1, op: "edit" }],
			totalAdded: 2,
			totalRemoved: 1,
			workerCount: 1,
			errorCount: 1,
			hasDeliverables: true,
		});
	});

	it("renders single-row RunReceiptBar and grounded iconized RunCheckpointFooter actions", () => {
		const grouped = groupTranscriptEntries(makeFixtureEntries());
		const runs = groupTranscriptIntoRuns(grouped);
		const receipt = extractRunReceipt(runs[1]!.worklogs, CWD);

		const onOpenFile = vi.fn();
		const receiptView = render(<RunReceiptBar receipt={receipt} onOpenFile={onOpenFile} />);
		fireEvent.click(receiptView.container.querySelector("[data-receipt-file='src/app.ts']")!);
		expect(onOpenFile).toHaveBeenCalledWith(`${CWD}/src/app.ts`);
		expect(receiptView.container.querySelector("[data-receipt-workers]")?.textContent).toContain("1 worker");
		expect(receiptView.container.querySelector("[data-receipt-errors]")?.textContent).toContain("1 failed");

		const onFork = vi.fn();
		const onNavigate = vi.fn();
		const footerView = render(
			<RunCheckpointFooter
				entryId="a2-final"
				runIndex={2}
				durationMs={2110}
				toolCount={3}
				errorCount={1}
				branchCount={2}
				copyText="Edited app.ts; 1 test failed."
				onFork={onFork}
				onNavigateTree={onNavigate}
			/>,
		);
		expect(footerView.container.querySelector("[data-run-branch-badge]")?.textContent).toContain("2 branches");
		fireEvent.click(footerView.container.querySelector("[data-entry-fork='a2-final']")!);
		expect(onFork).toHaveBeenCalledWith("a2-final");
		fireEvent.click(footerView.container.querySelector("[data-entry-navigate='a2-final']")!);
		expect(onNavigate).toHaveBeenCalledWith("a2-final");
	});
});
