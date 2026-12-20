import { fireEvent, render, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ToolCall, ToolResultMessage } from "../src/lib/types";
import { parsePendingAgentUIRequest } from "../src/nodes/client/normalize";
import type { AgentUIResponse, PendingAgentUIRequest } from "../src/nodes/contract";
import { buildResolvedApprovalRecord, settleApprovalRecord } from "../src/nodes/optimistic-ledger";
import { ApprovalCard } from "../src/nodes/workspace/AgentThreadView";
import { ToolView } from "../src/session/TimelineItemView";
import { findToolRenderer } from "../src/session/tools/registry";
import { toolCall, toolResultMessage } from "./support/fixtures";
import { renderInSession } from "./support/render";

const MULTI_REQ: Extract<PendingAgentUIRequest, { method: "ask_user" }> = {
	id: "ui-ask-1",
	method: "ask_user",
	title: "Design decisions",
	createdAt: 1_796_650_000_000,
	payload: {
		title: "Design decisions",
		submitLabel: "Apply choices",
		questions: [
			{
				id: "storage",
				header: "Storage",
				prompt: "Which backend?",
				kind: "single",
				options: [
					{ id: "sqlite", label: "SQLite", recommended: true, badge: "Zero deps" },
					{ id: "pg", label: "Postgres", description: "Remote server" },
				],
			},
			{
				id: "features",
				header: "Features",
				prompt: "Pick extras",
				kind: "multi",
				options: [
					{ id: "filter", label: "Inline filter" },
					{ id: "sort", label: "Column sort" },
				],
			},
			{
				id: "notes",
				header: "Notes",
				prompt: "Any constraints?",
				kind: "text",
				required: false,
				placeholder: "Optional constraints…",
			},
		],
	},
};

describe("ask_user interactive UI card, normalization, and Worklog renderer", () => {
	it("parses ask_user pending requests cleanly and builds human-readable resolved summaries", () => {
		const parsed = parsePendingAgentUIRequest(MULTI_REQ);
		expect(parsed).toEqual(MULTI_REQ);

		const resolved = settleApprovalRecord(
			buildResolvedApprovalRecord({
				requestId: MULTI_REQ.id,
				request: MULTI_REQ,
				response: {
					answers: [
						{ questionId: "storage", selected: ["sqlite"] },
						{ questionId: "features", selected: ["filter"], otherText: "Export CSV" },
					],
				},
				anchorEntryId: null,
			}),
		);
		expect(resolved.decisionLabel).toBe("Answered");
		expect(resolved.summary).toBe("Storage: SQLite · Features: Inline filter, Export CSV");
	});

	it("navigates multi-question tabs, supports keyboard shortcuts + Other + note, and submits structured answers", async () => {
		const submitted: Array<{ requestId: string; response: AgentUIResponse }> = [];
		const onRespond = vi.fn(async (requestId: string, response: AgentUIResponse) => {
			submitted.push({ requestId, response });
		});

		const { container } = render(
			<ApprovalCard agentId="ag-1" request={MULTI_REQ} onRespond={onRespond} />,
		);

		const card = container.querySelector<HTMLElement>("[data-card-ask-user='ui-ask-1']")!;
		expect(card).not.toBeNull();
		const submitBtn = card.querySelector<HTMLButtonElement>("[data-ask-user-submit]")!;
		expect(submitBtn.disabled).toBe(true);

		// Resting option keycap renders a single minimalist numeral; holding Alt/Meta expands the modifier keycap.
		const firstKeycap = card.querySelector<HTMLElement>("[data-ask-user-keycap='1']")!;
		expect(firstKeycap.querySelectorAll("[data-keycap]").length).toBe(1);
		expect(firstKeycap.querySelector("[data-keycap='1']")).not.toBeNull();
		fireEvent.keyDown(window, { key: "Alt", altKey: true });
		expect(firstKeycap.querySelector("[data-keycap='opt']")).not.toBeNull();
		expect(firstKeycap.querySelector("[data-keycap='1']")).not.toBeNull();
		fireEvent.keyUp(window, { key: "Alt", altKey: false });
		expect(firstKeycap.querySelectorAll("[data-keycap]").length).toBe(1);

		// Global Alt+1 / Cmd+1 selects SQLite even without clicking the card first.
		fireEvent.keyDown(window, { code: "Digit1", key: "¡", altKey: true });
		expect(card.querySelector("[data-ask-user-option='sqlite']")?.getAttribute("data-selected")).toBe("true");
		expect(card.querySelector("[data-ask-user-progress]")?.textContent).toBe("1/3");
		expect(submitBtn.disabled).toBe(true); // Q2 is still required

		// Move to Q2 via Next button, toggle `filter` via Cmd+1, and type custom `Other`.
		fireEvent.click(card.querySelector("[data-ask-user-next]")!);
		expect(card.querySelector("[data-ask-user-prompt]")?.textContent).toBe("Pick extras");
		fireEvent.keyDown(window, { code: "Digit1", key: "1", metaKey: true });
		expect(card.querySelector("[data-ask-user-option='filter']")?.getAttribute("data-selected")).toBe("true");
		const otherInput = card.querySelector<HTMLInputElement>("[data-ask-user-other-input='features']")!;
		fireEvent.change(otherInput, { target: { value: "Export CSV" } });

		// All required questions (Q1 + Q2; Q3 is optional) are now answered.
		expect(submitBtn.disabled).toBe(false);

		// Open optional note, type, and submit via Cmd+Enter right from the input.
		fireEvent.click(card.querySelector("[data-ask-user-add-note]")!);
		const noteInput = card.querySelector<HTMLInputElement>("[data-ask-user-note]")!;
		fireEvent.change(noteInput, { target: { value: "Ship fast" } });
		fireEvent.keyDown(noteInput, { key: "Enter", metaKey: true });

		expect(onRespond).toHaveBeenCalledTimes(1);
		expect(submitted[0]).toEqual({
			requestId: "ui-ask-1",
			response: {
				answers: [
					{ questionId: "storage", selected: ["sqlite"] },
					{ questionId: "features", selected: ["filter"], otherText: "Export CSV" },
				],
				note: "Ship fast",
			},
		});
	});

	it("dismisses cleanly with { cancelled: true } and renders ask_user Worklog tool card", () => {
		const onRespond = vi.fn(async () => {});
		const { container } = render(
			<ApprovalCard agentId="ag-1" request={MULTI_REQ} onRespond={onRespond} />,
		);
		fireEvent.click(container.querySelector("[data-approval-cancel]")!);
		expect(onRespond).toHaveBeenCalledWith("ui-ask-1", { cancelled: true });

		expect(findToolRenderer("ask_user").id).toBe("ask-user");
		const call = toolCall("c-ask", "ask_user", {
			title: "Design decisions",
			questions: [{ id: "storage", header: "Storage", prompt: "Which backend?" }],
		}) as ToolCall;
		const res = toolResultMessage("c-ask", "ask_user", "User answered", {
			details: {
				status: "answered",
				answers: [{ questionId: "storage", header: "Storage", prompt: "Which backend?", selected: [{ id: "sqlite", label: "SQLite" }] }],
			},
		}).message as ToolResultMessage;

		const toolView = renderInSession(<ToolView call={call} result={res} />);
		const node = toolView.container.querySelector<HTMLElement>("[data-tool='ask-user']")!;
		expect(node.querySelector("[data-ask-tool-card]")).not.toBeNull();
		expect(within(node).getByText("SQLite")).toBeTruthy();
	});
});
