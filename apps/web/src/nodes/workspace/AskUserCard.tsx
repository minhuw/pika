import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { Icon, uiIcon } from "../../components/icons";
import { KeycapGroup, type KeycapToken } from "../../components/Keycap";
import { PlainInput, PlainTextarea } from "../../components/PlainField";
import { cn } from "../../components/ui";
import { Tabs, TabsList, TabsTab } from "../../components/ui/tabs";
import { getDesktopBridge } from "../../lib/desktop";
import type { AgentUIResponse, AskUserAnswer, AskUserPayload, AskUserQuestion } from "../contract";
import { IS_MAC } from "../keys";
import { type AnswerToQuestion, isWriting, type TypedAnswers, useMessageDrafts } from "../message-drafts";

type QuestionDraft = AnswerToQuestion;

const EMPTY_DRAFT: QuestionDraft = { selected: [], otherActive: false, otherText: "" };
const NO_ANSWERS: TypedAnswers = { answers: {}, note: "", noteOpen: false };
/** While an input method composes, what stands on the screen is written this often: the composition may never end. */
const COMPOSING_WRITE_MS = 300;

/** Tracks mounted pending `AskUserCard` instances so global shortcuts target the active card cleanly. */
const activeAskCardIds: string[] = [];

function registerActiveAskCard(id: string): () => void {
	const existing = activeAskCardIds.indexOf(id);
	if (existing !== -1) activeAskCardIds.splice(existing, 1);
	activeAskCardIds.push(id);
	return () => {
		const idx = activeAskCardIds.indexOf(id);
		if (idx !== -1) activeAskCardIds.splice(idx, 1);
	};
}

function promoteActiveAskCard(id: string): void {
	const idx = activeAskCardIds.indexOf(id);
	if (idx !== -1 && idx !== activeAskCardIds.length - 1) {
		activeAskCardIds.splice(idx, 1);
		activeAskCardIds.push(id);
	}
}

/** Extracts digit 1..9 from either `event.code` (`Digit1`..`Digit9`, immune to macOS Option symbols like `¡`) or `event.key`. */
function extractDigit1To9(event: KeyboardEvent): number | null {
	const codeMatch = /^Digit([1-9])$/.exec(event.code);
	if (codeMatch) return Number(codeMatch[1]);
	if (/^[1-9]$/.test(event.key)) return Number(event.key);
	return null;
}

function isEditableElement(el: Element | null): boolean {
	if (!el || !(el instanceof HTMLElement)) return false;
	return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
}

function questionKind(question: AskUserQuestion): "single" | "multi" | "text" {
	if (question.kind === "text") return "text";
	if (!question.options || question.options.length === 0) return "text";
	return question.kind ?? "single";
}

function isQuestionAnswered(question: AskUserQuestion, draft: QuestionDraft | undefined): boolean {
	if (!draft) return false;
	const kind = questionKind(question);
	if (kind === "text") return draft.otherText.trim().length > 0;
	return draft.selected.length > 0 || (draft.otherActive && draft.otherText.trim().length > 0);
}

function buildAskUserAnswers(
	questions: readonly AskUserQuestion[],
	drafts: Readonly<Record<string, QuestionDraft>>,
): AskUserAnswer[] {
	const answers: AskUserAnswer[] = [];
	for (const question of questions) {
		const draft = drafts[question.id] ?? EMPTY_DRAFT;
		const kind = questionKind(question);
		if (kind === "text") {
			const text = draft.otherText.trim();
			if (text) answers.push({ questionId: question.id, otherText: text });
			continue;
		}
		const selected = draft.selected.length > 0 ? [...draft.selected] : undefined;
		const otherText = draft.otherActive && draft.otherText.trim() ? draft.otherText.trim() : undefined;
		if (selected || otherText) {
			answers.push({
				questionId: question.id,
				...(selected ? { selected } : {}),
				...(otherText ? { otherText } : {}),
			});
		}
	}
	return answers;
}

function SelectionGlyph({ kind, checked }: { kind: "single" | "multi"; checked: boolean }) {
	if (kind === "single") {
		return (
			<span
				aria-hidden="true"
				className={cn(
					"mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
					checked ? "border-accent bg-accent" : "border-line-strong bg-page",
				)}
			>
				{checked && <span className="size-1.5 rounded-full bg-on-accent" />}
			</span>
		);
	}
	return (
		<span
			aria-hidden="true"
			className={cn(
				"mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-xs border transition-colors",
				checked ? "border-accent bg-accent text-on-accent" : "border-line-strong bg-page text-transparent",
			)}
		>
			<Icon name="check" {...uiIcon(14)} />
		</span>
	);
}

export interface AskUserCardProps {
	/** Who asks. With it, what is typed is kept on this device until the question is answered or gone. */
	agentId?: string;
	requestId: string;
	title?: string;
	payload: AskUserPayload;
	busy?: boolean;
	error?: string;
	onSubmit: (response: AgentUIResponse) => void;
	onDismiss: () => void;
}

export function AskUserCard({
	agentId,
	requestId,
	title,
	payload,
	busy = false,
	error,
	onSubmit,
	onDismiss,
}: AskUserCardProps) {
	const questions = payload.questions;
	const [activeIndex, setActiveIndex] = useState(0);
	const kept = useMessageDrafts()?.answers;
	const [typed, setTyped] = useState<TypedAnswers>(() => (agentId && kept?.read(agentId, requestId)) || NO_ANSWERS);
	const { answers: drafts, note, noteOpen } = typed;
	const typedRef = useRef(typed);
	const composingRef = useRef(false);
	const composingWriteRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [heldModifier, setHeldModifier] = useState<"cmd" | "opt" | null>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const otherInputRef = useRef<HTMLInputElement>(null);

	const write = useCallback(() => {
		clearTimeout(composingWriteRef.current);
		composingWriteRef.current = undefined;
		if (agentId) kept?.write(agentId, requestId, typedRef.current);
	}, [agentId, kept, requestId]);
	const change = (next: TypedAnswers) => {
		typedRef.current = next;
		setTyped(next);
		if (!composingRef.current) write();
		else composingWriteRef.current ??= setTimeout(write, COMPOSING_WRITE_MS);
	};
	// What another window wrote, but not while somebody answers here.
	const follow = useCallback(() => {
		const stored = agentId && kept?.read(agentId, requestId);
		if (!stored || composingRef.current || isWriting(cardRef.current) || JSON.stringify(stored) === JSON.stringify(typedRef.current)) return;
		typedRef.current = stored;
		setTyped(stored);
	}, [agentId, kept, requestId]);
	useEffect(() => {
		if (!kept) return;
		const stop = kept.all.subscribe(follow);
		return () => {
			stop();
			if (composingWriteRef.current !== undefined) write();
		};
	}, [follow, kept, write]);

	const isDesktop = Boolean(getDesktopBridge());
	const optionShortcutHint = isDesktop ? (IS_MAC ? "⌘" : "Ctrl+") : IS_MAC ? "⌥" : "Alt+";

	const clampedIndex = Math.min(Math.max(0, activeIndex), Math.max(0, questions.length - 1));
	const activeQuestion = questions[clampedIndex]!;
	const activeKind = questionKind(activeQuestion);
	const activeDraft = drafts[activeQuestion.id] ?? EMPTY_DRAFT;
	const options = activeQuestion.options ?? [];
	const allowOther = activeKind !== "text" && activeQuestion.allowOther !== false;

	const answeredCount = questions.filter((q) => isQuestionAnswered(q, drafts[q.id])).length;
	const requiredQuestions = questions.filter((q) => q.required !== false);
	const requiredAnsweredCount = requiredQuestions.filter((q) => isQuestionAnswered(q, drafts[q.id])).length;
	const canSubmit = !busy && requiredAnsweredCount === requiredQuestions.length;
	const isMultiQuestion = questions.length > 1;
	const hasNext = clampedIndex < questions.length - 1;
	const hasPrev = clampedIndex > 0;
	const cardTitle = payload.title?.trim() || title?.trim() || (isMultiQuestion ? "Questions" : "Clarification");

	const updateDraft = (questionId: string, updater: (prev: QuestionDraft) => QuestionDraft) => {
		const { answers } = typedRef.current;
		change({ ...typedRef.current, answers: { ...answers, [questionId]: updater(answers[questionId] ?? EMPTY_DRAFT) } });
	};

	const selectOption = (optionId: string) => {
		if (busy) return;
		if (activeKind === "single") {
			updateDraft(activeQuestion.id, (prev) => ({
				...prev,
				selected: [optionId],
				otherActive: false,
			}));
			return;
		}
		updateDraft(activeQuestion.id, (prev) => {
			const exists = prev.selected.includes(optionId);
			return {
				...prev,
				selected: exists ? prev.selected.filter((id) => id !== optionId) : [...prev.selected, optionId],
			};
		});
	};

	const toggleOther = () => {
		if (busy) return;
		if (activeKind === "single") {
			updateDraft(activeQuestion.id, (prev) => ({
				...prev,
				selected: [],
				otherActive: true,
			}));
			queueMicrotask(() => otherInputRef.current?.focus());
			return;
		}
		const willActivate = !activeDraft.otherActive;
		updateDraft(activeQuestion.id, (prev) => ({
			...prev,
			otherActive: willActivate,
		}));
		if (willActivate) {
			queueMicrotask(() => otherInputRef.current?.focus());
		}
	};

	const handleOtherTextChange = (value: string) => {
		updateDraft(activeQuestion.id, (prev) => ({
			...prev,
			selected: activeKind === "single" ? [] : prev.selected,
			otherActive: true,
			otherText: value,
		}));
	};

	const handleSubmit = () => {
		if (!canSubmit) return;
		const answers = buildAskUserAnswers(questions, drafts);
		const cleanNote = note.trim();
		onSubmit({ answers, ...(cleanNote ? { note: cleanNote } : {}) });
	};

	const onWindowKeyDown = useEffectEvent((event: KeyboardEvent) => {
		if (busy || event.defaultPrevented) return;
		const cardEl = cardRef.current;
		if (!cardEl) return;

		const targetEl = event.target instanceof Element ? event.target : document.activeElement;
		const insideThisCard = Boolean(targetEl && cardEl.contains(targetEl));
		if (!insideThisCard) {
			// Only respond globally when this card is the active (topmost) ask card and focus isn't inside another input/dialog.
			if (activeAskCardIds[activeAskCardIds.length - 1] !== requestId) return;
			if (isEditableElement(targetEl)) return;
			if (targetEl?.closest('[role="dialog"], [data-card-ask-user]')) return;
		}

		// Cmd+Enter / Ctrl+Enter submits from anywhere in the card (or globally when idle).
		if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === "Enter") {
			event.preventDefault();
			handleSubmit();
			return;
		}

		const digit = extractDigit1To9(event);
		if (activeKind !== "text" && digit !== null && !event.shiftKey) {
			const optionCount = options.length + (allowOther ? 1 : 0);
			if (digit <= optionCount) {
				const isCmdDigit = (event.metaKey || event.ctrlKey) && !event.altKey;
				const isAltDigit = event.altKey && !event.metaKey && !event.ctrlKey;
				const isBareDigit = !event.metaKey && !event.ctrlKey && !event.altKey && !isEditableElement(targetEl);
				if (isCmdDigit || isAltDigit || isBareDigit) {
					event.preventDefault();
					const index = digit - 1;
					if (index < options.length) {
						selectOption(options[index]!.id);
					} else if (allowOther && index === options.length) {
						toggleOther();
					}
					return;
				}
			}
		}

		if (isEditableElement(targetEl)) return;

		if (isMultiQuestion && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === "ArrowRight" && hasNext) {
			event.preventDefault();
			setActiveIndex((idx) => Math.min(questions.length - 1, idx + 1));
			return;
		}
		if (isMultiQuestion && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === "ArrowLeft" && hasPrev) {
			event.preventDefault();
			setActiveIndex((idx) => Math.max(0, idx - 1));
		}
	});

	const syncHeldModifier = useEffectEvent((event: KeyboardEvent) => {
		if (busy) {
			setHeldModifier(null);
			return;
		}
		const cardEl = cardRef.current;
		const targetEl = event.target instanceof Element ? event.target : document.activeElement;
		const insideThisCard = Boolean(cardEl && targetEl && cardEl.contains(targetEl));
		const isTopActiveCard = activeAskCardIds[activeAskCardIds.length - 1] === requestId;
		if (!insideThisCard && !isTopActiveCard) {
			setHeldModifier(null);
			return;
		}
		if ((event.metaKey || event.ctrlKey) && !event.altKey) {
			setHeldModifier("cmd");
		} else if (event.altKey && !event.metaKey && !event.ctrlKey) {
			setHeldModifier("opt");
		} else {
			setHeldModifier(null);
		}
	});

	useEffect(() => {
		const unregister = registerActiveAskCard(requestId);
		const onKeyDown = (event: KeyboardEvent) => {
			syncHeldModifier(event);
			onWindowKeyDown(event);
		};
		const onKeyUp = (event: KeyboardEvent) => syncHeldModifier(event);
		const onBlur = () => setHeldModifier(null);
		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("keyup", onKeyUp);
		window.addEventListener("blur", onBlur);
		return () => {
			window.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("keyup", onKeyUp);
			window.removeEventListener("blur", onBlur);
			unregister();
		};
	}, [requestId]);

	const optionKeysFor = (digit: number): KeycapToken[] =>
		heldModifier ? [heldModifier, String(digit)] : [String(digit)];

	return (
		<div
			ref={cardRef}
			className="flex flex-col"
			onPointerDown={() => promoteActiveAskCard(requestId)}
			onFocusCapture={() => promoteActiveAskCard(requestId)}
			onCompositionStart={() => {
				composingRef.current = true;
			}}
			onCompositionEnd={() => {
				composingRef.current = false;
				write();
			}}
			data-card-ask-user={requestId}
			data-ask-user-count={String(questions.length)}
		>
			<div className="flex min-h-7 items-center justify-between gap-2 border-b border-line bg-sidebar/70 px-3.5 py-1.5">
				<div className="flex min-w-0 items-center gap-2">
					<Icon name="message" {...uiIcon(14)} className="shrink-0 text-yellow-glyph" />
					<h3 className="truncate text-ui font-semibold text-ink" data-ask-user-title="">
						{cardTitle}
					</h3>
					{isMultiQuestion && (
						<span className="shrink-0 rounded-xs bg-code px-1.5 py-px font-mono text-meta text-muted tnum" data-ask-user-progress="">
							{answeredCount}/{questions.length}
						</span>
					)}
				</div>
			</div>

			{payload.description && (
				<p className="border-b border-line/60 bg-page px-3.5 py-2 text-talk text-muted">
					{payload.description}
				</p>
			)}

			{isMultiQuestion && (
				<Tabs
					value={clampedIndex}
					onValueChange={(value) => {
						if (typeof value === "number") setActiveIndex(value);
					}}
				>
					<TabsList
						variant="bare"
						activateOnFocus
						loopFocus={false}
						aria-label="Questions"
						data-ask-user-tabs=""
						className="gap-1 overflow-x-auto border-b border-line bg-sidebar/35 px-3 py-1.5"
					>
						{questions.map((q, idx) => {
							const answered = isQuestionAnswered(q, drafts[q.id]);
							return (
								<TabsTab
									key={q.id}
									value={idx}
									disabled={busy}
									data-ask-user-tab={q.id}
									data-ask-user-answered={answered ? "true" : "false"}
									className="h-6 rounded-xs px-2 text-meta text-muted hover:bg-hover/65 hover:text-ink data-active:bg-page data-active:font-medium data-active:text-ink"
								>
									<span
										className={cn(
											"inline-flex size-4 shrink-0 items-center justify-center rounded-full font-mono text-meta leading-none tnum",
											answered ? "bg-green-soft text-green" : "bg-code text-subtle",
										)}
										aria-hidden="true"
									>
										{answered ? <Icon name="check" {...uiIcon(14)} /> : idx + 1}
									</span>
									<span className="max-w-[140px] truncate">{q.header?.trim() || `Q${idx + 1}`}</span>
								</TabsTab>
							);
						})}
					</TabsList>
				</Tabs>
			)}

			<div className="bg-page px-3.5 py-3" data-ask-user-question={activeQuestion.id}>
				<div className="flex flex-wrap items-baseline gap-2">
					<p className="text-talk font-medium text-ink" data-ask-user-prompt="">
						{activeQuestion.prompt}
					</p>
					{activeKind === "multi" && (
						<span className="rounded-xs bg-code px-1.5 py-px font-sans text-meta text-subtle">
							Multi-select
						</span>
					)}
					{activeQuestion.required === false && (
						<span className="rounded-xs bg-code px-1.5 py-px font-sans text-meta text-subtle">
							Optional
						</span>
					)}
				</div>
				{activeQuestion.description && (
					<p className="mt-1 text-talk text-muted">{activeQuestion.description}</p>
				)}

				{activeKind === "text" ? (
					<div className="mt-2.5">
						<PlainTextarea
							rows={2}
							value={activeDraft.otherText}
							disabled={busy}
							placeholder={activeQuestion.placeholder ?? "Type your response…"}
							onChange={(e) => handleOtherTextChange(e.target.value)}
							data-ask-user-text-input={activeQuestion.id}
							className="w-full resize-y rounded-sm border border-line-strong bg-page px-2.5 py-2 text-ui text-ink outline-none transition-colors placeholder:text-subtle focus:border-blue"
						/>
					</div>
				) : (
					<div
						className="mt-2.5 space-y-1.5"
						role={activeKind === "single" ? "radiogroup" : "group"}
						aria-label={activeQuestion.prompt}
					>
						{options.map((opt, idx) => {
							const checked = activeDraft.selected.includes(opt.id);
							return (
								<button
									key={opt.id}
									type="button"
									role={activeKind === "single" ? "radio" : "checkbox"}
									aria-checked={checked}
									disabled={busy}
									onClick={() => selectOption(opt.id)}
									data-ask-user-option={opt.id}
									data-selected={checked ? "true" : "false"}
									className={cn(
										"group/opt flex w-full cursor-pointer items-start gap-2.5 rounded-sm border px-3 py-2 text-left transition-colors outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph disabled:cursor-default disabled:opacity-60",
										checked
											? "border-ink/45 bg-soft"
											: "border-line bg-page hover:border-line-strong hover:bg-sidebar/55",
									)}
								>
									<SelectionGlyph kind={activeKind} checked={checked} />
									<span className="min-w-0 flex-1">
										<span className="flex flex-wrap items-center gap-1.5">
											<span className="text-ui font-medium text-ink">{opt.label}</span>
											{opt.recommended && (
												<span className="rounded-xs bg-green-soft px-1.5 py-px font-sans text-meta font-medium text-green">
													Recommended
												</span>
											)}
											{opt.badge && (
												<span className="rounded-xs bg-code px-1.5 py-px font-mono text-meta text-muted">
													{opt.badge}
												</span>
											)}
										</span>
										{opt.description && (
											<span className="mt-0.5 block text-meta text-muted">
												{opt.description}
											</span>
										)}
									</span>
									{idx < 9 && (
										<span className="ml-auto mt-px shrink-0" data-ask-user-keycap={String(idx + 1)}>
											<KeycapGroup
												keys={optionKeysFor(idx + 1)}
												active={checked}
												elevated={heldModifier !== null}
												title={`Press ${idx + 1} or ${optionShortcutHint}${idx + 1}`}
												keycapClassName={
													checked || heldModifier !== null
														? undefined
														: "group-hover/opt:border-line-strong group-hover/opt:bg-soft group-hover/opt:text-muted"
												}
											/>
										</span>
									)}
								</button>
							);
						})}

						{allowOther && (
							<div
								className={cn(
									"group/opt flex items-start gap-2.5 rounded-sm border px-3 py-2 transition-colors",
									activeDraft.otherActive
										? "border-ink/45 bg-soft"
										: "border-line bg-page hover:border-line-strong hover:bg-sidebar/55",
								)}
								data-ask-user-other={activeQuestion.id}
								data-selected={activeDraft.otherActive ? "true" : "false"}
							>
								<button
									type="button"
									role={activeKind === "single" ? "radio" : "checkbox"}
									aria-checked={activeDraft.otherActive}
									aria-label="Other custom answer"
									disabled={busy}
									onClick={toggleOther}
									className="cursor-pointer outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph"
									data-ask-user-other-toggle=""
								>
									<SelectionGlyph kind={activeKind} checked={activeDraft.otherActive} />
								</button>
								<div className="min-w-0 flex-1">
									<PlainInput
										ref={otherInputRef}
										type="text"
										value={activeDraft.otherText}
										disabled={busy}
										placeholder={activeQuestion.placeholder ?? "Other — type a custom answer…"}
										onFocus={() => {
											if (!activeDraft.otherActive) toggleOther();
										}}
										onChange={(e) => handleOtherTextChange(e.target.value)}
										data-ask-user-other-input={activeQuestion.id}
										className="w-full bg-transparent text-ui text-ink outline-none placeholder:text-subtle"
									/>
								</div>
								{options.length < 9 && (
									<span className="mt-px shrink-0" data-ask-user-keycap={String(options.length + 1)}>
										<KeycapGroup
											keys={optionKeysFor(options.length + 1)}
											active={activeDraft.otherActive}
											elevated={heldModifier !== null}
											title={`Press ${options.length + 1} or ${optionShortcutHint}${options.length + 1}`}
											keycapClassName={
												activeDraft.otherActive || heldModifier !== null
													? undefined
													: "group-hover/opt:border-line-strong group-hover/opt:bg-soft group-hover/opt:text-muted"
											}
										/>
									</span>
								)}
							</div>
						)}
					</div>
				)}

				{noteOpen && (
					<div className="mt-2.5">
						<PlainInput
							type="text"
							value={note}
							disabled={busy}
							onChange={(e) => change({ ...typedRef.current, note: e.target.value })}
							placeholder="Optional extra context for the agent…"
							aria-label="Additional note"
							data-ask-user-note=""
							className="h-7 w-full rounded-sm border border-line-strong bg-page px-2.5 text-ui text-ink outline-none placeholder:text-subtle focus:border-blue"
						/>
					</div>
				)}

				{error && (
					<div role="alert" className="mt-2.5 rounded-xs border border-red/30 bg-red-soft px-2.5 py-1.5 text-meta text-red" data-approval-error="">
						{error}
					</div>
				)}
			</div>

			<div className="flex items-center justify-between gap-2 border-t border-line bg-sidebar/45 px-3.5 py-2">
				<div className="flex items-center gap-1.5">
					{isMultiQuestion && hasPrev && (
						<button
							type="button"
							disabled={busy}
							onClick={() => setActiveIndex((idx) => Math.max(0, idx - 1))}
							data-ask-user-prev=""
							className="inline-flex h-7 cursor-pointer items-center rounded-sm px-2 text-ui text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
						>
							Back
						</button>
					)}
					<button
						type="button"
						disabled={busy}
						onClick={onDismiss}
						data-approval-cancel=""
						className="inline-flex h-7 cursor-pointer items-center rounded-sm px-2 text-ui text-subtle transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
					>
						Dismiss
					</button>
					{!noteOpen && (
						<button
							type="button"
							disabled={busy}
							onClick={() => change({ ...typedRef.current, noteOpen: true })}
							data-ask-user-add-note=""
							className="inline-flex h-7 cursor-pointer items-center rounded-sm px-2 text-meta text-subtle transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
						>
							+ Note
						</button>
					)}
				</div>
				<div className="flex items-center gap-1.5">
					{isMultiQuestion && hasNext && (
						<button
							type="button"
							disabled={busy}
							onClick={() => setActiveIndex((idx) => Math.min(questions.length - 1, idx + 1))}
							data-ask-user-next=""
							className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-sm bg-soft px-2.5 text-ui font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45"
						>
							<span>Next</span>
							<Icon name="arrowRight" {...uiIcon(14)} />
						</button>
					)}
					<button
						type="button"
						disabled={!canSubmit}
						onClick={handleSubmit}
						data-ask-user-submit=""
						className={cn(
							"inline-flex h-7 cursor-pointer items-center gap-2 rounded-sm bg-ink text-ui font-medium text-page transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40",
							isMultiQuestion && !canSubmit && requiredQuestions.length > 0 ? "px-3" : "pl-3 pr-2",
						)}
					>
						<span>{payload.submitLabel?.trim() || "Submit"}</span>
						{isMultiQuestion && !canSubmit && requiredQuestions.length > 0 ? (
							<span className="font-mono text-meta opacity-75 tnum">
								({requiredAnsweredCount}/{requiredQuestions.length})
							</span>
						) : (
							<span className="hidden sm:inline-flex" data-ask-user-submit-keys="">
								<KeycapGroup tone="solid" keys={["cmd", "enter"]} />
							</span>
						)}
					</button>
				</div>
			</div>
		</div>
	);
}
