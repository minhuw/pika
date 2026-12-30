// @vitest-environment jsdom
import type { AgentChange, Proposal, ProposalEdit, ProposalPart } from "@pika/documents";
import { fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ProposalCard } from "../src/documents/ProposalCard";
import { RecentDecisions } from "../src/documents/ReviewControls";
import type { ReviewState } from "../src/documents/useReview";

const proposal: Proposal = {
	id: "p",
	author: { kind: "agent", agent: { name: "Atlas", sessionId: "s" } },
	document: { kind: "cloud", id: "test" },
	turnId: "turn",
	createdAt: 1,
	updatedAt: 2,
	state: "open",
	edits: [],
};
function card(parts: ProposalPart[], revision = 1, highlighted?: string) {
	const edit: ProposalEdit = { id: "change", revision, label: "Places", kind: "replaced", state: "open", parts };
	return (
		<ProposalCard
			proposal={proposal}
			edit={edit}
			actions={{ busy: false, decide: vi.fn(), ask: vi.fn(), highlighted }}
			primary
			onReveal={vi.fn()}
		/>
	);
}
const cell = (key: string, before = "120", after = "96"): ProposalPart => ({
	key,
	kind: "replaced",
	label: key + " · Signups",
	before: { text: before },
	after: { text: after },
	anchor: { kind: "table.cell", data: { columnId: "signups", rowId: key }, label: key, quote: before },
});

it("keeps the detail above the decisions stable until a place is opened", () => {
	const added: ProposalPart = { key: "new", kind: "inserted", label: "Slide 2", after: { text: "New title" } };
	const other: ProposalPart = { key: "other", kind: "inserted", label: "Slide 3", after: { text: "Other title" } };
	const parts = [added, other];
	const { container, rerender } = render(card(parts));
	const detail = () => container.querySelector("[data-place-detail]")?.textContent;
	expect(detail()).toBeUndefined();
	rerender(card(parts, 1, added.key));
	expect(detail()).toBeUndefined();
	fireEvent.click(container.querySelector('[data-place-key="new"] button')!);
	expect(detail()).toContain("New title");
	rerender(card(parts, 1, other.key));
	expect(detail()).toContain("New title");
});

it("keeps the automatic comparison visible when another row is highlighted", () => {
	const parts: ProposalPart[] = [
		{ key: "edit", kind: "replaced", label: "Title", before: { text: "Monday" }, after: { text: "Friday" } },
		{ key: "move", kind: "replaced", label: "Map", detail: "position" },
	];
	const { container, rerender } = render(card(parts));
	const comparison = container.querySelector("[data-place-detail]");
	expect(comparison?.textContent).toContain("Friday");
	rerender(card(parts, 1, "move"));
	expect(container.querySelector("[data-place-detail]")).toBe(comparison);
});

it("does not hide the new words behind a shared prefix and opens the full text in the card", () => {
	const start = "Registration closes in the evening. ".repeat(30);
	const end = " at the north gate.".repeat(30);
	const { container, getByText } = render(card([cell("East", start + "Friday" + end, start + "Sunday" + end), cell("West")]));
	const label = container.querySelector("[data-place-name]")!;
	expect(label.textContent).toBe("East · Signups");
	const pair = container.querySelector("[data-place-values]")!;
	expect(pair.textContent).toBe("…Friday…→…Sunday…");
	fireEvent.click(label);
	const detail = container.querySelector("[data-place-detail]")!;
	expect(detail.querySelector("ins")?.textContent).toContain("Sunday");
	fireEvent.click(getByText("Show more"));
	expect(detail.textContent).toContain(start);
	expect(detail.textContent).toContain(end);
});

it("keeps the next record focused when the group heading vanishes", () => {
	const cells = Array.from({ length: 6 }, (_, i) => cell("Gate " + i));
	const added: ProposalPart = { key: "added", kind: "inserted", label: "Check total" };
	const { container, rerender } = render(card([added, ...cells]));
	fireEvent.click(container.querySelector("[aria-expanded=false]")!);
	fireEvent.click(container.querySelector('[data-place-key="Gate 1"] [data-proposal-action=reject]')!);
	const original = HTMLElement.prototype.scrollIntoView;
	try {
		HTMLElement.prototype.scrollIntoView = vi.fn();
		rerender(card([added, ...cells.filter((c) => c.key !== "Gate 1")], 2));
		expect(container.querySelector("[data-place-key]")?.getAttribute("data-place-key")).toBe("added");
		expect(document.activeElement?.textContent).toContain("Gate 2 · Signups");
		expect(document.activeElement?.hasAttribute("data-proposal-action")).toBe(false);
	} finally {
		HTMLElement.prototype.scrollIntoView = original;
	}
});

it("cuts History at a whole word and keeps the full decision in the tip and accessible name", () => {
	const label = "Accepted 1 of 3 places from Atlas · " + "Before registration ".repeat(14) + "go to Room Q.";
	const change = { id: "accepted", createdAt: 12, accepted: true, status: "kept", revertible: true, summary: label } as AgentChange;
	const { container } = render(
		<RecentDecisions review={{ entries: [], busy: false } as unknown as ReviewState} changes={[change]} disabled={false} />,
	);
	const tip = container.querySelector<HTMLElement>("[data-recent-decisions] [title]")!;
	expect(tip.title).toBe(label);
	expect(tip.getAttribute("aria-label")).toBe(label);
	expect(tip.textContent).toMatch(/(Before|registration)…$/);
	expect(container.querySelector("button")!.getAttribute("aria-label")).toBe("Undo " + label);
});
