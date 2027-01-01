import { fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import type { AskUserQuestion } from "../src/nodes/contract";
import type { AnswerToQuestion } from "../src/nodes/message-drafts";
import { EMPTY_QUESTION_DRAFT, QuestionCard } from "../src/nodes/workspace/QuestionCard";

const SINGLE: AskUserQuestion = {
	id: "q1",
	prompt: "Which branch?",
	kind: "single",
	options: [
		{ id: "main", label: "main", recommended: true },
		{ id: "feature", label: "feature" },
	],
};

function Harness({ question }: { question: AskUserQuestion }) {
	const [draft, setDraft] = useState<AnswerToQuestion>(EMPTY_QUESTION_DRAFT);
	return (
		<>
			<QuestionCard question={question} draft={draft} onDraftChange={setDraft} />
			<output data-testid="draft">{JSON.stringify(draft)}</output>
		</>
	);
}

describe("QuestionCard", () => {
	it("selects one option, and the own answer replaces it", () => {
		const { container, getByTestId } = render(<Harness question={SINGLE} />);
		const read = () => JSON.parse(getByTestId("draft").textContent ?? "{}") as AnswerToQuestion;

		fireEvent.click(container.querySelector("[data-ask-user-option='main']")!);
		expect(read()).toMatchObject({ selected: ["main"], otherActive: false });
		expect(container.querySelector("[data-ask-user-option='main']")?.getAttribute("data-selected")).toBe("true");

		const otherInput = container.querySelector<HTMLInputElement>("[data-ask-user-other-input='q1']")!;
		fireEvent.change(otherInput, { target: { value: "release-1" } });
		expect(read()).toMatchObject({ selected: [], otherActive: true, otherText: "release-1" });
		expect(container.querySelector("[data-ask-user-option='main']")?.getAttribute("data-selected")).toBe("false");
		expect(container.querySelector("[data-ask-user-other='q1']")?.getAttribute("data-selected")).toBe("true");
	});

	it("without options it is a text field", () => {
		const question: AskUserQuestion = { id: "q2", prompt: "Anything else?", kind: "text", placeholder: "Tell me" };
		const { container, getByTestId } = render(<Harness question={question} />);
		expect(container.querySelector("[data-ask-user-option]")).toBeNull();
		const field = container.querySelector<HTMLTextAreaElement>("[data-ask-user-text-input='q2']")!;
		expect(field.tagName).toBe("TEXTAREA");
		expect(field.placeholder).toBe("Tell me");
		fireEvent.change(field, { target: { value: "Only on main" } });
		expect(JSON.parse(getByTestId("draft").textContent ?? "{}")).toMatchObject({ otherText: "Only on main" });
	});
});
