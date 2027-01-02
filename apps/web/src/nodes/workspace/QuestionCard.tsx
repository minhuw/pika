/**
 * One question with its options and own-answer row, controlled by `draft` and `onDraftChange`.
 * A tap selects; it never sends. `AskUserCard` wraps it with tabs, keys, note and footer, and
 * passes its key caps as `optionEnd` and `otherEnd`.
 */
import { type KeyboardEvent, type ReactNode, type RefObject, useRef } from "react";
import { Icon, uiIcon } from "../../components/icons";
import { Checkbox, CheckboxIndicator, cn, OptionRow, RadioGroup, RadioGroupItem, Textarea } from "../../components/ui";
import type { AskUserOption, AskUserQuestion } from "../contract";
import type { AnswerToQuestion } from "../message-drafts";

const OTHER_RADIO_VALUE = "__other__";
const optionRadioValue = (optionId: string) => `opt:${optionId}`;

const OTHER_GLYPH_CLASS =
	"mt-0.5 inline-flex size-4 shrink-0 items-center justify-center border border-line-strong bg-page text-on-accent transition-colors data-checked:border-accent data-checked:bg-accent data-disabled:border-faint data-disabled:bg-soft data-checked:data-disabled:border-faint data-checked:data-disabled:bg-faint data-checked:data-disabled:text-on-accent";

function handleOtherToggleEnter(event: KeyboardEvent<HTMLElement> & { preventBaseUIHandler: () => void }, disabled: boolean) {
	if (event.key !== "Enter") return;
	event.preventBaseUIHandler();
	if (!disabled && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
		event.preventDefault();
		event.currentTarget.click();
	}
}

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
	otherInputRef?: RefObject<HTMLTextAreaElement | null>;
	/** Hides the visible prompt text when a parent header already displays it in full. */
	hidePrompt?: boolean;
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
	hidePrompt = false,
	className,
	children,
}: QuestionCardProps) {
	const fallbackOtherRef = useRef<HTMLTextAreaElement | null>(null);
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

	const selectedOptionId = kind === "single" ? draft.selected.find((id) => options.some((opt) => opt.id === id)) : undefined;
	const radioValue =
		kind === "single"
			? draft.otherActive && allowOther
				? OTHER_RADIO_VALUE
				: selectedOptionId !== undefined
					? optionRadioValue(selectedOptionId)
					: null
			: null;

	const handleRadioChange = (next: string | null) => {
		if (disabled || kind !== "single" || next === null) return;
		if (next === OTHER_RADIO_VALUE) {
			if (!draft.otherActive) onDraftChange(toggleOtherDraft(draft, "single"));
			return;
		}
		if (next.startsWith("opt:")) {
			selectOption(next.slice(4));
		}
	};

	const otherRow = allowOther && (
		<div
			data-disabled={disabled ? "" : undefined}
			className={cn(
				"group/opt flex items-start gap-2.5 rounded-sm border px-3 py-2 transition-colors",
				draft.otherActive
					? "border-ink/45 bg-soft data-disabled:border-line"
					: disabled
						? "border-line bg-page"
						: "border-line bg-page hover:border-line-strong hover:bg-sidebar/55",
			)}
			onClick={(event) => {
				if (disabled) return;
				const target = event.target instanceof Element ? event.target : null;
				if (target?.closest("[data-ask-user-other-toggle]") || target?.closest("textarea")) return;
				if (!draft.otherActive) onDraftChange(toggleOtherDraft(draft, kind));
				otherRef.current?.focus();
			}}
			data-ask-user-other={question.id}
			data-selected={draft.otherActive ? "true" : "false"}
		>
			{kind === "single" ? (
				<RadioGroupItem
					value={OTHER_RADIO_VALUE}
					aria-label="Other custom answer"
					disabled={disabled}
					{...(!disabled && radioValue !== null ? { tabIndex: radioValue === OTHER_RADIO_VALUE ? 0 : -1 } : {})}
					onClick={() => {
						if (!disabled) queueMicrotask(() => otherRef.current?.focus());
					}}
					onKeyDown={(event) => handleOtherToggleEnter(event, disabled)}
					data-ask-user-other-toggle=""
					className={cn(OTHER_GLYPH_CLASS, "rounded-full")}
				/>
			) : (
				<Checkbox
					checked={draft.otherActive}
					disabled={disabled}
					onCheckedChange={() => toggleOther()}
					onKeyDown={(event) => handleOtherToggleEnter(event, disabled)}
					aria-label="Other custom answer"
					data-ask-user-other-toggle=""
					className={cn(OTHER_GLYPH_CLASS, "rounded-xs")}
				>
					<CheckboxIndicator>
						<Icon name="check" {...uiIcon(14)} />
					</CheckboxIndicator>
				</Checkbox>
			)}
			<div className="min-w-0 flex-1">
				<Textarea
					ref={otherRef}
					rows={1}
					autoGrow
					value={draft.otherText}
					disabled={disabled}
					aria-label={question.prompt ? `Other answer for ${question.prompt}` : "Other answer"}
					placeholder={question.placeholder ?? "Other — type a custom answer…"}
					onClick={() => {
						if (!draft.otherActive) onDraftChange(toggleOtherDraft(draft, kind));
					}}
					onFocus={(event) => {
						event.stopPropagation();
					}}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing || event.keyCode === 229) {
							if (event.key === "Enter") event.stopPropagation();
							return;
						}
						if (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End") {
							event.stopPropagation();
						}
					}}
					onChange={(e) => changeOtherText(e.target.value)}
					data-ask-user-other-input={question.id}
					className="block min-h-0 border-0 bg-transparent px-0 py-0 shadow-none focus:border-transparent focus:shadow-none disabled:bg-transparent"
				/>
			</div>
			{otherEnd && (
				<span className="mt-px shrink-0" data-ask-user-keycap={String(options.length + 1)}>
					{otherEnd}
				</span>
			)}
		</div>
	);

	const hasHeader = !hidePrompt || kind === "multi" || question.required === false;
	const bodyTopClass = hasHeader || question.description ? "mt-2.5" : "mt-1";

	return (
		<div className={cn("bg-page px-3.5 py-3", className)} data-ask-user-question={question.id} data-question-card={question.id}>
			{hasHeader && (
				<div className="flex flex-wrap items-baseline gap-2">
					{!hidePrompt && (
						<p className="whitespace-pre-wrap text-talk font-medium text-ink [overflow-wrap:anywhere]" data-ask-user-prompt="">
							{question.prompt}
						</p>
					)}
					{kind === "multi" && <span className="rounded-xs bg-code px-1.5 py-px font-sans text-meta text-subtle">Multi-select</span>}
					{question.required === false && <span className="rounded-xs bg-code px-1.5 py-px font-sans text-meta text-subtle">Optional</span>}
				</div>
			)}
			{question.description && (
				<p className="mt-1 whitespace-pre-wrap text-talk text-muted [overflow-wrap:anywhere]">{question.description}</p>
			)}

			{kind === "text" ? (
				<div className={bodyTopClass}>
					<Textarea
						rows={2}
						autoGrow
						value={draft.otherText}
						disabled={disabled}
						aria-label={question.prompt ? `Answer ${question.prompt}` : "Your answer"}
						placeholder={question.placeholder ?? "Type your response…"}
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing || event.keyCode === 229) {
								if (event.key === "Enter") event.stopPropagation();
							}
						}}
						onChange={(e) => changeOtherText(e.target.value)}
						data-ask-user-text-input={question.id}
						className="min-h-0 bg-page transition-colors"
					/>
				</div>
			) : kind === "single" ? (
				<RadioGroup<string | null>
					key={question.id}
					value={radioValue}
					disabled={disabled}
					onValueChange={handleRadioChange}
					onKeyDownCapture={(event) => {
						const target = event.target instanceof HTMLElement ? event.target : null;
						if (
							event.key === "ArrowLeft" ||
							event.key === "ArrowRight" ||
							(target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA"))
						) {
							event.preventBaseUIHandler();
						}
					}}
					onKeyDown={(event) => {
						if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
							event.preventBaseUIHandler();
						}
					}}
					aria-label={question.prompt}
					className={cn(bodyTopClass, "gap-1.5")}
				>
					{options.map((opt, idx) => {
						const itemValue = optionRadioValue(opt.id);
						return (
							<OptionRow
								key={opt.id}
								kind="single"
								value={itemValue}
								label={opt.label}
								detail={opt.description}
								recommended={opt.recommended}
								badge={opt.badge}
								end={optionEnd?.(opt, idx)}
								disabled={disabled}
								{...(!disabled && radioValue !== null ? { tabIndex: radioValue === itemValue ? 0 : -1 } : {})}
								data-ask-user-option={opt.id}
							/>
						);
					})}

					{otherRow}
				</RadioGroup>
			) : (
				<div className={cn(bodyTopClass, "space-y-1.5")} role="group" aria-label={question.prompt}>
					{options.map((opt, idx) => {
						const checked = draft.selected.includes(opt.id);
						return (
							<OptionRow
								key={opt.id}
								kind="multi"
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

					{otherRow}
				</div>
			)}

			{children}
		</div>
	);
}
