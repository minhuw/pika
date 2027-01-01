/**
 * One question with its options and own-answer row, controlled by `draft` and `onDraftChange`.
 * A tap selects; it never sends. `AskUserCard` wraps it with tabs, keys, note and footer, and
 * passes its key caps as `optionEnd` and `otherEnd`.
 */
import { type ReactNode, type RefObject, useRef } from "react";
import { cn, Input, OptionRow, Pressable, SelectionGlyph, Textarea } from "../../components/ui";
import type { AskUserOption, AskUserQuestion } from "../contract";
import type { AnswerToQuestion } from "../message-drafts";

export const EMPTY_QUESTION_DRAFT: AnswerToQuestion = { selected: [], otherActive: false, otherText: "" };

export function questionKind(question: AskUserQuestion): "single" | "multi" | "text" {
	if (question.kind === "text") return "text";
	if (!question.options || question.options.length === 0) return "text";
	return question.kind ?? "single";
}

export function isQuestionAnswered(question: AskUserQuestion, draft: AnswerToQuestion | undefined): boolean {
	if (!draft) return false;
	const kind = questionKind(question);
	if (kind === "text") return draft.otherText.trim().length > 0;
	return draft.selected.length > 0 || (draft.otherActive && draft.otherText.trim().length > 0);
}

export function selectOptionDraft(draft: AnswerToQuestion, kind: "single" | "multi", optionId: string): AnswerToQuestion {
	if (kind === "single") return { ...draft, selected: [optionId], otherActive: false };
	const exists = draft.selected.includes(optionId);
	return { ...draft, selected: exists ? draft.selected.filter((id) => id !== optionId) : [...draft.selected, optionId] };
}

export function toggleOtherDraft(draft: AnswerToQuestion, kind: "single" | "multi"): AnswerToQuestion {
	if (kind === "single") return { ...draft, selected: [], otherActive: true };
	return { ...draft, otherActive: !draft.otherActive };
}

export function changeOtherTextDraft(draft: AnswerToQuestion, kind: "single" | "multi" | "text", value: string): AnswerToQuestion {
	return { ...draft, selected: kind === "single" ? [] : draft.selected, otherActive: true, otherText: value };
}

export interface QuestionCardProps {
	question: AskUserQuestion;
	draft: AnswerToQuestion;
	onDraftChange: (next: AnswerToQuestion) => void;
	disabled?: boolean;
	/** Trailing element of each option row, for example its keycap. */
	optionEnd?: (option: AskUserOption, index: number) => ReactNode;
	/** Trailing element of the own-answer row. */
	otherEnd?: ReactNode;
	/** Lets the caller focus the own-answer field after a keyboard shortcut. */
	otherInputRef?: RefObject<HTMLInputElement | null>;
	className?: string;
	children?: ReactNode;
}

export function QuestionCard({
	question,
	draft,
	onDraftChange,
	disabled = false,
	optionEnd,
	otherEnd,
	otherInputRef,
	className,
	children,
}: QuestionCardProps) {
	const fallbackOtherRef = useRef<HTMLInputElement | null>(null);
	const otherRef = otherInputRef ?? fallbackOtherRef;
	const kind = questionKind(question);
	const options = question.options ?? [];
	const allowOther = kind !== "text" && question.allowOther !== false;

	const selectOption = (optionId: string) => {
		if (disabled || kind === "text") return;
		onDraftChange(selectOptionDraft(draft, kind, optionId));
	};

	const toggleOther = () => {
		if (disabled || kind === "text") return;
		const willActivate = kind === "single" || !draft.otherActive;
		onDraftChange(toggleOtherDraft(draft, kind));
		if (willActivate) queueMicrotask(() => otherRef.current?.focus());
	};

	const changeOtherText = (value: string) => {
		if (disabled) return;
		onDraftChange(changeOtherTextDraft(draft, kind, value));
	};

	return (
		<div className={cn("bg-page px-3.5 py-3", className)} data-ask-user-question={question.id} data-question-card={question.id}>
			<div className="flex flex-wrap items-baseline gap-2">
				<p className="text-talk font-medium text-ink" data-ask-user-prompt="">
					{question.prompt}
				</p>
				{kind === "multi" && <span className="rounded-xs bg-code px-1.5 py-px font-sans text-meta text-subtle">Multi-select</span>}
				{question.required === false && <span className="rounded-xs bg-code px-1.5 py-px font-sans text-meta text-subtle">Optional</span>}
			</div>
			{question.description && <p className="mt-1 text-talk text-muted">{question.description}</p>}

			{kind === "text" ? (
				<div className="mt-2.5">
					<Textarea
						rows={2}
						value={draft.otherText}
						disabled={disabled}
						placeholder={question.placeholder ?? "Type your response…"}
						onChange={(e) => changeOtherText(e.target.value)}
						data-ask-user-text-input={question.id}
						className="min-h-0 resize-y bg-page transition-colors"
					/>
				</div>
			) : (
				<div className="mt-2.5 space-y-1.5" role={kind === "single" ? "radiogroup" : "group"} aria-label={question.prompt}>
					{options.map((opt, idx) => {
						const checked = draft.selected.includes(opt.id);
						return (
							<OptionRow
								key={opt.id}
								kind={kind}
								checked={checked}
								label={opt.label}
								detail={opt.description}
								recommended={opt.recommended}
								badge={opt.badge}
								end={optionEnd?.(opt, idx)}
								disabled={disabled}
								onSelect={() => selectOption(opt.id)}
								data-ask-user-option={opt.id}
							/>
						);
					})}

					{allowOther && (
						<div
							className={cn(
								"group/opt flex items-start gap-2.5 rounded-sm border px-3 py-2 transition-colors",
								draft.otherActive ? "border-ink/45 bg-soft" : "border-line bg-page hover:border-line-strong hover:bg-sidebar/55",
							)}
							data-ask-user-other={question.id}
							data-selected={draft.otherActive ? "true" : "false"}
						>
							<Pressable
								role={kind === "single" ? "radio" : "checkbox"}
								aria-checked={draft.otherActive}
								aria-label="Other custom answer"
								disabled={disabled}
								onClick={toggleOther}
								data-ask-user-other-toggle=""
							>
								<SelectionGlyph kind={kind} checked={draft.otherActive} />
							</Pressable>
							<div className="min-w-0 flex-1">
								<Input
									ref={otherRef}
									type="text"
									value={draft.otherText}
									disabled={disabled}
									placeholder={question.placeholder ?? "Other — type a custom answer…"}
									onFocus={() => {
										if (!draft.otherActive) toggleOther();
									}}
									onChange={(e) => changeOtherText(e.target.value)}
									data-ask-user-other-input={question.id}
									className="h-auto border-0 bg-transparent px-0 py-0 shadow-none focus:border-transparent focus:shadow-none disabled:bg-transparent"
								/>
							</div>
							{otherEnd && (
								<span className="mt-px shrink-0" data-ask-user-keycap={String(options.length + 1)}>
									{otherEnd}
								</span>
							)}
						</div>
					)}
				</div>
			)}

			{children}
		</div>
	);
}
