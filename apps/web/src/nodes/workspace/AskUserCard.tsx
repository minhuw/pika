import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Icon, uiIcon } from "../../components/icons";
import { KeycapGroup, type KeycapToken } from "../../components/Keycap";
import { Button, cn, Input, StatusLabel } from "../../components/ui";
import { Tabs, TabsList, TabsTab } from "../../components/ui/tabs";
import { getDesktopBridge } from "../../lib/desktop";
import type { AgentUIResponse, AskUserAnswer, AskUserOption, AskUserPayload, AskUserQuestion } from "../contract";
import { IS_MAC } from "../keys";
import { type AnswerToQuestion, isWriting, type TypedAnswers, useMessageDrafts } from "../message-drafts";
import { EMPTY_QUESTION_DRAFT, isQuestionAnswered, QuestionCard, questionKind, selectOptionDraft, toggleOtherDraft } from "./QuestionCard";

type QuestionDraft = AnswerToQuestion;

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

function buildAskUserAnswers(questions: readonly AskUserQuestion[], drafts: Readonly<Record<string, QuestionDraft>>): AskUserAnswer[] {
	const answers: AskUserAnswer[] = [];
	for (const question of questions) {
		const draft = drafts[question.id] ?? EMPTY_QUESTION_DRAFT;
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

export interface AskUserAgentQuestionStatus {
	readonly label: string;
	readonly tone: "blue" | "yellow" | "neutral";
	readonly readOnly: boolean;
	readonly state: "with_bot" | "open" | "answered" | "offline";
}

export interface AskUserCardProps {
	/** Who asks. With it, what is typed is kept on this device until the question is answered or gone. */
	agentId?: string;
	requestId: string;
	title?: string;
	payload: AskUserPayload;
	busy?: boolean;
	error?: string;
	/** Status badge and read-only lock when this `ask_user` belongs to a Bot-controlled Agent. */
	agentQuestionStatus?: AskUserAgentQuestionStatus | undefined;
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
	agentQuestionStatus,
	onSubmit,
	onDismiss,
}: AskUserCardProps) {
	const questions = useMemo(
		() =>
			agentQuestionStatus
				? payload.questions.map((q) =>
						q.options && q.options.length > 0 && !q.options.some((opt) => opt.recommended !== undefined)
							? { ...q, options: q.options.map((opt, idx) => (idx === 0 ? { ...opt, recommended: true } : opt)) }
							: q,
					)
				: payload.questions,
		[agentQuestionStatus, payload.questions],
	);
	const [activeIndex, setActiveIndex] = useState(0);
	const kept = useMessageDrafts()?.answers;
	const [typed, setTyped] = useState<TypedAnswers>(() => (agentId && kept?.read(agentId, requestId)) || NO_ANSWERS);
	const { answers: drafts, note, noteOpen } = typed;
	const typedRef = useRef(typed);
	const composingRef = useRef(false);
	const composingWriteRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [heldModifier, setHeldModifier] = useState<"cmd" | "opt" | null>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	const otherInputRef = useRef<HTMLTextAreaElement>(null);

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
		if (!stored || composingRef.current || isWriting(cardRef.current) || JSON.stringify(stored) === JSON.stringify(typedRef.current))
			return;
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
	const activeDraft = drafts[activeQuestion.id] ?? EMPTY_QUESTION_DRAFT;
	const options = activeQuestion.options ?? [];
	const allowOther = activeKind !== "text" && activeQuestion.allowOther !== false;

	const readOnly = Boolean(agentQuestionStatus?.readOnly);
	const controlsDisabled = busy || readOnly;
	const answeredCount = questions.filter((q) => isQuestionAnswered(q, drafts[q.id])).length;
	const requiredQuestions = questions.filter((q) => q.required !== false);
	const requiredAnsweredCount = requiredQuestions.filter((q) => isQuestionAnswered(q, drafts[q.id])).length;
	const canSubmit = !controlsDisabled && requiredAnsweredCount === requiredQuestions.length;
	const isMultiQuestion = questions.length > 1;
	const hasNext = clampedIndex < questions.length - 1;
	const hasPrev = clampedIndex > 0;
	const cardTitle = payload.title?.trim() || title?.trim() || (isMultiQuestion ? "Questions" : "Clarification");

	const updateDraft = (questionId: string, updater: (prev: QuestionDraft) => QuestionDraft) => {
		const { answers } = typedRef.current;
		change({ ...typedRef.current, answers: { ...answers, [questionId]: updater(answers[questionId] ?? EMPTY_QUESTION_DRAFT) } });
	};

	const selectOption = (optionId: string) => {
		if (controlsDisabled || activeKind === "text") return;
		updateDraft(activeQuestion.id, (prev) => selectOptionDraft(prev, activeKind, optionId));
	};

	const toggleOther = () => {
		if (controlsDisabled || activeKind === "text") return;
		const willActivate = activeKind === "single" || !activeDraft.otherActive;
		updateDraft(activeQuestion.id, (prev) => toggleOtherDraft(prev, activeKind));
		if (willActivate) {
			queueMicrotask(() => otherInputRef.current?.focus());
		}
	};

	const handleSubmit = () => {
		if (!canSubmit) return;
		const answers = buildAskUserAnswers(questions, drafts);
		const cleanNote = note.trim();
		onSubmit({ answers, ...(cleanNote ? { note: cleanNote } : {}) });
	};

	const onWindowKeyDown = useEffectEvent((event: KeyboardEvent) => {
		if (controlsDisabled || event.defaultPrevented) return;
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
			if (event.isComposing || event.keyCode === 229) return;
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
		if (controlsDisabled) {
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

	const optionKeysFor = (digit: number): KeycapToken[] => (heldModifier ? [heldModifier, String(digit)] : [String(digit)]);
	const optionEnd = (opt: AskUserOption, idx: number) => {
		if (readOnly || idx >= 9) return undefined;
		const checked = activeDraft.selected.includes(opt.id);
		return (
			<span data-ask-user-keycap={String(idx + 1)}>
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
		);
	};
	const otherEnd =
		!readOnly && options.length < 9 ? (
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
		) : undefined;

	const headerIconTone =
		agentQuestionStatus?.state === "offline"
			? "text-subtle"
			: agentQuestionStatus?.state === "with_bot" || agentQuestionStatus?.state === "answered"
				? "text-blue-glyph"
				: "text-yellow-glyph";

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
					<Icon name="message" {...uiIcon(14)} className={cn("shrink-0", headerIconTone)} />
					<h3 className="truncate text-ui font-semibold text-ink" data-ask-user-title="">
						{cardTitle}
					</h3>
					{isMultiQuestion && (
						<span className="shrink-0 rounded-xs bg-code px-1.5 py-px font-mono text-meta text-muted tnum" data-ask-user-progress="">
							{answeredCount}/{questions.length}
						</span>
					)}
				</div>
				{agentQuestionStatus && (
					<StatusLabel tone={agentQuestionStatus.tone} className="shrink-0" data-ask-user-agent-status={agentQuestionStatus.state}>
						{agentQuestionStatus.label}
					</StatusLabel>
				)}
			</div>

			{payload.description && <p className="border-b border-line/60 bg-page px-3.5 py-2 text-talk text-muted">{payload.description}</p>}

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
									className="group/tab h-6 rounded-xs px-2 text-meta text-muted hover:bg-hover/65 hover:text-ink data-active:bg-page data-active:font-medium data-active:text-ink"
								>
									<span
										className={cn(
											"inline-flex size-4 shrink-0 items-center justify-center rounded-full font-mono text-meta leading-none tnum",
											answered ? "bg-green-soft text-green" : "bg-code text-subtle",
											"group-disabled/tab:bg-code group-disabled/tab:text-faint group-data-disabled/tab:bg-code group-data-disabled/tab:text-faint",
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

			<QuestionCard
				question={activeQuestion}
				draft={activeDraft}
				onDraftChange={(next) => updateDraft(activeQuestion.id, () => next)}
				disabled={controlsDisabled}
				optionEnd={optionEnd}
				otherEnd={otherEnd}
				otherInputRef={otherInputRef}
			>
				{!readOnly && noteOpen && (
					<div className="mt-2.5">
						<Input
							type="text"
							value={note}
							disabled={busy}
							onChange={(e) => change({ ...typedRef.current, note: e.target.value })}
							placeholder="Optional extra context for the agent…"
							aria-label="Additional note"
							data-ask-user-note=""
							className="bg-page"
						/>
					</div>
				)}

				{error && (
					<div
						role="alert"
						className="mt-2.5 rounded-xs border border-red/30 bg-red-soft px-2.5 py-1.5 text-meta text-red"
						data-approval-error=""
					>
						{error}
					</div>
				)}
			</QuestionCard>

			{!readOnly && (
				<div className="flex items-center justify-between gap-2 border-t border-line bg-sidebar/45 px-3.5 py-2">
					<div className="flex items-center gap-1.5">
						{isMultiQuestion && hasPrev && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={busy}
								onClick={() => setActiveIndex((idx) => Math.max(0, idx - 1))}
								data-ask-user-prev=""
								className="text-muted"
							>
								Back
							</Button>
						)}
						<Button
							type="button"
							variant="ghost"
							size="sm"
							disabled={busy}
							onClick={onDismiss}
							data-approval-cancel=""
							className="text-subtle"
						>
							Dismiss
						</Button>
						{!noteOpen && (
							<Button
								type="button"
								variant="ghost"
								size="xs"
								disabled={busy}
								onClick={() => change({ ...typedRef.current, noteOpen: true })}
								data-ask-user-add-note=""
								className="text-subtle"
							>
								+ Note
							</Button>
						)}
					</div>
					<div className="flex items-center gap-1.5">
						{isMultiQuestion && hasNext && (
							<Button
								type="button"
								variant="secondary"
								size="sm"
								disabled={busy}
								onClick={() => setActiveIndex((idx) => Math.min(questions.length - 1, idx + 1))}
								data-ask-user-next=""
							>
								<span>Next</span>
								<Icon name="arrowRight" {...uiIcon(14)} />
							</Button>
						)}
						<Button
							type="button"
							variant="primary"
							disabled={!canSubmit}
							onClick={handleSubmit}
							data-ask-user-submit=""
							className={cn(
								"gap-2 disabled:cursor-not-allowed",
								isMultiQuestion && !canSubmit && requiredQuestions.length > 0 ? "px-3" : "pl-3 pr-2",
							)}
						>
							<span>{payload.submitLabel?.trim() || "Submit"}</span>
							{isMultiQuestion && !canSubmit && requiredQuestions.length > 0 ? (
								<span className="font-mono text-meta tnum">
									({requiredAnsweredCount}/{requiredQuestions.length})
								</span>
							) : (
								<span className="hidden sm:inline-flex" data-ask-user-submit-keys="">
									<KeycapGroup tone="solid" keys={["cmd", "enter"]} />
								</span>
							)}
						</Button>
					</div>
				</div>
			)}
		</div>
	);
}
