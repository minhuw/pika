import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskUserQuestion } from "../src/nodes/contract";
import type { AnswerToQuestion } from "../src/nodes/message-drafts";
import { Keycap } from "../src/components/Keycap";
import { AskUserCard } from "../src/nodes/workspace/AskUserCard";
import { EMPTY_QUESTION_DRAFT, QuestionCard } from "../src/nodes/workspace/QuestionCard";

afterEach(() => cleanup());

const SINGLE: AskUserQuestion = {
	id: "q1",
	prompt: "Which branch?",
	kind: "single",
	options: [
		{ id: "main", label: "main", recommended: true },
		{ id: "feature", label: "feature" },
	],
};

const MULTI: AskUserQuestion = {
	id: "qm",
	prompt: "Which extras?",
	kind: "multi",
	options: [
		{ id: "lint", label: "Lint" },
		{ id: "typecheck", label: "Typecheck" },
	],
};

function Harness({ question, initial = EMPTY_QUESTION_DRAFT }: { question: AskUserQuestion; initial?: AnswerToQuestion }) {
	const [draft, setDraft] = useState<AnswerToQuestion>(initial);
	return (
		<>
			<QuestionCard question={question} draft={draft} onDraftChange={setDraft} />
			<output data-testid="draft">{JSON.stringify(draft)}</output>
		</>
	);
}

function FormHarness({ question, onFormSubmit }: { question: AskUserQuestion; onFormSubmit: () => void }) {
	const [draft, setDraft] = useState<AnswerToQuestion>(EMPTY_QUESTION_DRAFT);
	return (
		<form
			onSubmit={(e) => {
				e.preventDefault();
				onFormSubmit();
			}}
		>
			<QuestionCard question={question} draft={draft} onDraftChange={setDraft} />
			<button type="submit">Send</button>
		</form>
	);
}

describe("QuestionCard", () => {
	it("selects one option, and the own answer replaces it", () => {
		const { container, getByTestId } = render(<Harness question={SINGLE} />);
		const read = () => JSON.parse(getByTestId("draft").textContent ?? "{}") as AnswerToQuestion;

		const main = container.querySelector<HTMLElement>("[data-ask-user-option='main']")!;
		const otherToggle = container.querySelector<HTMLElement>("[data-ask-user-other-toggle]")!;
		fireEvent.click(main);
		expect(read()).toMatchObject({ selected: ["main"], otherActive: false });
		expect(main.getAttribute("role")).toBe("radio");
		expect(main.getAttribute("aria-checked")).toBe("true");
		expect(main.hasAttribute("data-checked")).toBe(true);

		const otherInput = container.querySelector<HTMLTextAreaElement>("[data-ask-user-other-input='q1']")!;
		fireEvent.change(otherInput, { target: { value: "release-1" } });
		expect(read()).toMatchObject({ selected: [], otherActive: true, otherText: "release-1" });
		expect(main.getAttribute("aria-checked")).toBe("false");
		expect(otherToggle.getAttribute("role")).toBe("radio");
		expect(otherToggle.getAttribute("aria-checked")).toBe("true");
		expect(container.querySelector("[data-ask-user-other='q1']")?.getAttribute("data-selected")).toBe("true");
	});

	it("moves between single-choice options with arrow keys and puts Tab on the chosen option", async () => {
		const { container, getByTestId } = render(<Harness question={SINGLE} />);
		const read = () => JSON.parse(getByTestId("draft").textContent ?? "{}") as AnswerToQuestion;

		const group = container.querySelector<HTMLElement>("[role='radiogroup']")!;
		const main = container.querySelector<HTMLElement>("[data-ask-user-option='main']")!;
		const feature = container.querySelector<HTMLElement>("[data-ask-user-option='feature']")!;
		const otherToggle = container.querySelector<HTMLElement>("[data-ask-user-other-toggle]")!;
		expect(group).not.toBeNull();

		// Nothing chosen yet: Tab lands on the first option.
		expect(main.getAttribute("tabindex")).toBe("0");
		expect(feature.getAttribute("tabindex")).toBe("-1");
		expect(otherToggle.getAttribute("tabindex")).toBe("-1");

		// Focus first option and move down with ArrowDown -> focuses and selects second option.
		main.focus();
		fireEvent.keyDown(main, { key: "ArrowDown" });
		await waitFor(() => expect(document.activeElement).toBe(feature));
		expect(read()).toMatchObject({ selected: ["feature"], otherActive: false });
		expect(feature.getAttribute("aria-checked")).toBe("true");
		expect(feature.getAttribute("tabindex")).toBe("0");
		expect(main.getAttribute("tabindex")).toBe("-1");

		// ArrowDown again -> focuses and selects the own-answer radio toggle without trapping focus in the input.
		fireEvent.keyDown(feature, { key: "ArrowDown" });
		await waitFor(() => expect(document.activeElement).toBe(otherToggle));
		expect(read()).toMatchObject({ selected: [], otherActive: true });
		expect(otherToggle.getAttribute("aria-checked")).toBe("true");
		expect(otherToggle.getAttribute("tabindex")).toBe("0");
		expect(feature.getAttribute("tabindex")).toBe("-1");

		// ArrowUp moves back to the previous option.
		fireEvent.keyDown(otherToggle, { key: "ArrowUp" });
		await waitFor(() => expect(document.activeElement).toBe(feature));
		expect(read()).toMatchObject({ selected: ["feature"], otherActive: false });
		expect(feature.getAttribute("tabindex")).toBe("0");
	});

	it("keeps arrow keys inside the own-answer field without changing the choice", async () => {
		const { container, getByTestId } = render(<Harness question={SINGLE} />);
		const read = () => JSON.parse(getByTestId("draft").textContent ?? "{}") as AnswerToQuestion;

		const main = container.querySelector<HTMLElement>("[data-ask-user-option='main']")!;
		const otherToggle = container.querySelector<HTMLElement>("[data-ask-user-other-toggle]")!;
		const otherInput = container.querySelector<HTMLTextAreaElement>("[data-ask-user-other-input='q1']")!;

		fireEvent.click(main);
		expect(main.getAttribute("tabindex")).toBe("0");

		// Tabbing through the own-answer field does not wipe out the chosen option; clicking or typing activates it.
		otherInput.focus();
		expect(read()).toMatchObject({ selected: ["main"], otherActive: false });
		fireEvent.change(otherInput, { target: { value: "release-2" } });
		expect(read()).toMatchObject({ selected: [], otherActive: true, otherText: "release-2" });
		expect(otherToggle.getAttribute("tabindex")).toBe("0");
		expect(main.getAttribute("tabindex")).toBe("-1");

		// Caret at start or end: arrow keys stay in the input and never change the choice.
		otherInput.setSelectionRange(0, 0);
		for (const key of ["ArrowLeft", "ArrowUp", "ArrowDown", "ArrowRight", "Home", "End"]) {
			fireEvent.keyDown(otherInput, { key });
		}
		otherInput.setSelectionRange(otherInput.value.length, otherInput.value.length);
		for (const key of ["ArrowRight", "ArrowDown", "ArrowUp", "ArrowLeft"]) {
			fireEvent.keyDown(otherInput, { key });
		}
		await Promise.resolve();
		expect(document.activeElement).toBe(otherInput);
		expect(read()).toMatchObject({ selected: [], otherActive: true, otherText: "release-2" });
		expect(otherToggle.getAttribute("aria-checked")).toBe("true");
	});

	it("keeps Tab on the chosen option after digit shortcuts and never sends on tap", () => {
		const onSubmit = vi.fn();
		const { container } = render(
			<AskUserCard requestId="req-1" payload={{ title: "Branch", questions: [SINGLE] }} onSubmit={onSubmit} onDismiss={vi.fn()} />,
		);
		const main = container.querySelector<HTMLElement>("[data-ask-user-option='main']")!;
		const feature = container.querySelector<HTMLElement>("[data-ask-user-option='feature']")!;

		fireEvent.click(main);
		expect(onSubmit).not.toHaveBeenCalled();
		expect(main.getAttribute("aria-checked")).toBe("true");

		fireEvent.keyDown(window, { code: "Digit2", key: "2" });
		expect(onSubmit).not.toHaveBeenCalled();
		expect(feature.getAttribute("aria-checked")).toBe("true");
		expect(feature.getAttribute("tabindex")).toBe("0");
		expect(main.getAttribute("tabindex")).toBe("-1");
	});

	it("submits on Cmd+Enter from a clicked single-choice or multi-choice option", () => {
		const onSingleSubmit = vi.fn();
		const singleView = render(
			<AskUserCard
				requestId="req-cmd-single"
				payload={{ title: "Branch", questions: [SINGLE] }}
				onSubmit={onSingleSubmit}
				onDismiss={vi.fn()}
			/>,
		);
		const main = singleView.container.querySelector<HTMLElement>("[data-ask-user-option='main']")!;
		main.focus();
		fireEvent.click(main);
		fireEvent.keyDown(main, { key: "Enter", metaKey: true });
		expect(onSingleSubmit).toHaveBeenCalledTimes(1);
		singleView.unmount();

		const onMultiSubmit = vi.fn();
		const multiView = render(
			<AskUserCard
				requestId="req-cmd-multi"
				payload={{ title: "Extras", questions: [MULTI] }}
				onSubmit={onMultiSubmit}
				onDismiss={vi.fn()}
			/>,
		);
		const lint = multiView.container.querySelector<HTMLElement>("[data-ask-user-option='lint']")!;
		lint.focus();
		fireEvent.click(lint);
		fireEvent.keyDown(lint, { key: "Enter", metaKey: true });
		expect(onMultiSubmit).toHaveBeenCalledTimes(1);
	});

	it("selects on Enter without submitting a surrounding form", async () => {
		const onSingleFormSubmit = vi.fn();
		const singleView = render(<FormHarness question={SINGLE} onFormSubmit={onSingleFormSubmit} />);
		const main = singleView.container.querySelector<HTMLElement>("[data-ask-user-option='main']")!;
		main.focus();
		fireEvent.keyDown(main, { key: "Enter" });
		await Promise.resolve();
		expect(main.getAttribute("aria-checked")).toBe("true");
		expect(onSingleFormSubmit).not.toHaveBeenCalled();

		const singleOther = singleView.container.querySelector<HTMLElement>("[data-ask-user-other-toggle]")!;
		singleOther.focus();
		fireEvent.keyDown(singleOther, { key: "Enter" });
		await Promise.resolve();
		expect(singleOther.getAttribute("aria-checked")).toBe("true");
		expect(onSingleFormSubmit).not.toHaveBeenCalled();
		singleView.unmount();

		const onMultiFormSubmit = vi.fn();
		const multiView = render(<FormHarness question={MULTI} onFormSubmit={onMultiFormSubmit} />);
		const lint = multiView.container.querySelector<HTMLElement>("[data-ask-user-option='lint']")!;
		lint.focus();
		fireEvent.keyDown(lint, { key: "Enter" });
		await Promise.resolve();
		expect(lint.getAttribute("aria-checked")).toBe("true");
		expect(onMultiFormSubmit).not.toHaveBeenCalled();

		const multiOther = multiView.container.querySelector<HTMLElement>("[data-ask-user-other-toggle]")!;
		multiOther.focus();
		fireEvent.keyDown(multiOther, { key: "Enter" });
		await Promise.resolve();
		expect(multiOther.getAttribute("aria-checked")).toBe("true");
		expect(onMultiFormSubmit).not.toHaveBeenCalled();
	});

	it("keeps Left and Right for question tabs when a single-choice option is focused", async () => {
		const { container } = render(
			<AskUserCard
				requestId="req-tabs"
				payload={{
					title: "Choices",
					questions: [
						{ ...SINGLE, header: "Branch" },
						{ ...MULTI, header: "Extras" },
					],
				}}
				onSubmit={vi.fn()}
				onDismiss={vi.fn()}
			/>,
		);
		const main = container.querySelector<HTMLElement>("[data-ask-user-option='main']")!;
		main.focus();
		fireEvent.click(main);
		expect(main.getAttribute("aria-checked")).toBe("true");

		fireEvent.keyDown(main, { key: "ArrowRight" });
		await Promise.resolve();
		expect(container.querySelector("[data-ask-user-prompt]")?.textContent).toBe("Which extras?");

		fireEvent.keyDown(window, { key: "ArrowLeft" });
		expect(container.querySelector("[data-ask-user-prompt]")?.textContent).toBe("Which branch?");
		expect(container.querySelector("[data-ask-user-option='main']")?.getAttribute("aria-checked")).toBe("true");
	});

	it("toggles multi-choice options and own-answer independently with Base UI checkboxes", () => {
		const { container, getByTestId } = render(<Harness question={MULTI} />);
		const read = () => JSON.parse(getByTestId("draft").textContent ?? "{}") as AnswerToQuestion;

		const lint = container.querySelector<HTMLElement>("[data-ask-user-option='lint']")!;
		const otherToggle = container.querySelector<HTMLElement>("[data-ask-user-other-toggle]")!;
		expect(lint.getAttribute("role")).toBe("checkbox");
		expect(otherToggle.getAttribute("role")).toBe("checkbox");

		fireEvent.click(lint);
		fireEvent.click(otherToggle);
		expect(read()).toMatchObject({ selected: ["lint"], otherActive: true });
		expect(lint.getAttribute("aria-checked")).toBe("true");
		expect(otherToggle.getAttribute("aria-checked")).toBe("true");

		fireEvent.click(otherToggle);
		expect(read()).toMatchObject({ selected: ["lint"], otherActive: false });
		expect(otherToggle.getAttribute("aria-checked")).toBe("false");
	});

	it("marks disabled rows so keycaps fade and the selected edge returns to the normal line", () => {
		const { container } = render(
			<QuestionCard
				question={MULTI}
				draft={{ selected: ["lint"], otherActive: true, otherText: "" }}
				onDraftChange={vi.fn()}
				disabled
				optionEnd={() => <Keycap token="1" active />}
				otherEnd={<Keycap token="3" active />}
			/>,
		);
		const option = container.querySelector<HTMLElement>("[data-ask-user-option='lint']")!;
		expect(option.hasAttribute("data-disabled")).toBe(true);
		expect(option.hasAttribute("data-checked")).toBe(true);
		expect(option.className).toContain("data-checked:data-disabled:border-line");
		const optionCap = option.querySelector<HTMLElement>("[data-keycap]")!;
		expect(optionCap.className).toContain("group-data-disabled/opt:bg-sidebar/80");
		expect(optionCap.className).toContain("group-data-disabled/opt:text-faint");

		const other = container.querySelector<HTMLElement>("[data-ask-user-other='qm']")!;
		expect(other.hasAttribute("data-disabled")).toBe(true);
		expect(other.className).toContain("data-disabled:border-line");
		expect(other.className).toContain("bg-soft");
		expect(other.querySelector<HTMLElement>("[data-keycap]")!.className).toContain("group-data-disabled/opt:text-faint");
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
