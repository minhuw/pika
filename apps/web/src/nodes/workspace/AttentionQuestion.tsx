/**
 * Shared question card for `bot_question` (and `agent_question`) across Needs you, Bot Home, the chat and the item drawer.
 * Questions stack vertically; each has option rows (the first marked `Recommended`) and an own-answer row. A tap selects
 * and never sends. Drafts live in `useMessageDrafts().answers` under `("attention", itemId)` across places and reloads.
 */
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, ConfirmDialog, cn, Pressable, SkeletonLines, StatusLabel } from "../../components/ui";
import { ApiError, apiErrorCode } from "../../lib/api";
import type { NodeView } from "../client";
import {
	type AskUserQuestion,
	type AttentionItem,
	type AttentionResolveRequest,
	type Question,
	type QuestionAgent,
	type QuestionDelivery,
	type QuestionItem,
	type QuestionUnused,
	sanitize,
} from "../contract";
import { isWriting, type TypedAnswers, useMessageDrafts } from "../message-drafts";
import {
	draftMatchesRecordedAnswers,
	isInteractiveQuestionState,
	isTerminalAttentionState,
	normalizedAnswerForQuestion,
} from "../useAttention";
import { EMPTY_QUESTION_DRAFT, QuestionCard } from "./QuestionCard";

const ATTENTION_DRAFT_SCOPE = "attention";
const NO_ANSWERS: TypedAnswers = { answers: {}, note: "", noteOpen: false };
const COMPOSING_WRITE_MS = 300;
const COPIED_RESET_MS = 1_500;

export type QuestionPlace = "chat" | "needs_you" | "bot_home" | "item" | "agent";

/** Resolves whether an Agent's machine is online: prefers the live node list when loaded, falling back to the server snapshot. */
export function resolveQuestionAgentOnline(
	agent: QuestionAgent | undefined,
	nodes: readonly NodeView[] | undefined,
): boolean | undefined {
	if (!agent) return undefined;
	if (nodes && nodes.length > 0) {
		const live = nodes.find((node) => node.info.id === agent.nodeId);
		if (live) return live.info.online || live.link.kind === "ready";
	}
	return agent.online;
}

export interface QuestionRecord {
	itemId: string;
	kind: string;
	state: string;
	title?: string | null | undefined;
	body?: string | null | undefined;
	resolution?: string | null | undefined;
	questions?: readonly Question[] | undefined;
	answers?: readonly string[] | undefined;
	answeredFrom?: string | undefined;
	delivery?: QuestionDelivery | undefined;
	item?: QuestionItem | undefined;
	agent?: QuestionAgent | undefined;
	unused?: QuestionUnused | undefined;
}

export interface AttentionQuestionProps {
	item: QuestionRecord;
	from: QuestionPlace;
	onResolve?: ((itemId: string, req: AttentionResolveRequest) => Promise<unknown> | unknown) | undefined;
	/** True when the card displays a lost 409 conflict kept in `useAttention().lost`. */
	lost?: boolean;
	/** Called when dismissing a lost card: removes it from `lost` locally without a request. */
	onForget?: ((itemId: string) => void) | undefined;
	/** Compact layout inside narrow panes (sidebar `Needs you`, `BotHomePane`). */
	compact?: boolean;
	/** Three-line loading skeleton (e.g. a closed question read from the server in the chat). */
	loading?: boolean;
	/** Error from loading the question, shown with `Retry`. */
	loadError?: string | null | undefined;
	onRetry?: (() => void) | undefined;
	/** Title already displayed in full by a parent header; hides a matching first question prompt so it is printed once. */
	shownTitle?: string | undefined;
	/** Fires when the owner has or clears unsent typed words (for drawer discard guards). */
	onDirtyChange?: ((dirty: boolean) => void) | undefined;
	/** Called after Send answer, Dismiss, or dismissing a lost card completes (e.g. to focus the chat composer). */
	onSettled?: (() => void) | undefined;
	/** Opens the Agent behind an `agent_question`. */
	onOpenAgent?: ((nodeId: string, agentId: string) => void) | undefined;
	/** Live node views used to check machine online state when loaded instead of stale server snapshots. */
	nodes?: readonly NodeView[] | undefined;
	className?: string;
}

const collapseLine = (text: string | null | undefined): string => text?.replace(/\s+/g, " ").trim() ?? "";

export function questionsOfItem(item: Pick<QuestionRecord, "questions" | "body" | "title">): readonly Question[] {
	if (item.questions && item.questions.length > 0) return item.questions;
	const text = sanitize(item.body).trim() || sanitize(item.title).trim();
	return [{ question: text, options: [] }];
}

function toAskUserQuestion(question: Question, index: number): AskUserQuestion {
	const hasOptions = question.options.length > 0;
	return {
		id: String(index),
		prompt: sanitize(question.question).trim(),
		kind: hasOptions ? "single" : "text",
		required: true,
		allowOther: hasOptions,
		placeholder: hasOptions ? "Other answer…" : "Your answer",
		options: question.options.map((opt, optIdx) => ({
			id: String(optIdx),
			label: sanitize(opt.label),
			...(opt.detail ? { description: sanitize(opt.detail) } : {}),
			...(optIdx === 0 ? { recommended: true } : {}),
		})),
	};
}

export function answeredFromLabel(from: string | null | undefined): string {
	switch (from) {
		case "chat":
			return "Answered in the chat";
		case "needs_you":
			return "Answered in Needs you";
		case "bot_home":
			return "Answered in Bot Home";
		case "item":
			return "Answered on the item";
		case "agent":
			return "Answered at the Agent";
		case "bot":
			return "Answered by the Bot";
		case "phone":
			return "Answered on the phone";
		default:
			return "Answered";
	}
}

export function deliveryMeta(delivery: QuestionDelivery | string | null | undefined): { text: string; tone: "blue" | "yellow" | "red" } | null {
	switch (delivery) {
		case "pending":
			return { text: "Sending", tone: "blue" };
		case "held":
			return { text: "Bot is paused", tone: "yellow" };
		case "failed":
			return { text: "Not delivered", tone: "red" };
		default:
			return null;
	}
}

function extractConflictItem(error: unknown): AttentionItem | null {
	if (!(error instanceof ApiError) || error.status !== 409) return null;
	const body = error.body && typeof error.body === "object" ? (error.body as { details?: unknown }) : undefined;
	const details = body?.details && typeof body.details === "object" ? (body.details as { item?: unknown }) : undefined;
	const candidate = details?.item;
	if (!candidate || typeof candidate !== "object" || typeof (candidate as { itemId?: unknown }).itemId !== "string") return null;
	return candidate as AttentionItem;
}

function formatResolveError(error: unknown): string {
	const code = apiErrorCode(error);
	if (code === "answer_too_large") return "Your answer is too long.";
	return error instanceof Error ? error.message : String(error);
}

function formatOwnAnswersForCopy(questions: readonly Question[], answers: readonly string[]): string {
	if (questions.length <= 1) return answers[0] ?? "";
	const parts: string[] = [];
	for (let i = 0; i < questions.length; i += 1) {
		const ans = answers[i]?.trim();
		if (!ans) continue;
		const prompt = sanitize(questions[i]?.question).trim();
		parts.push(prompt ? `${prompt}\n${ans}` : ans);
	}
	return parts.join("\n\n");
}

function QuestionAnswersList({
	questions,
	answers,
	compact,
	hideFirstPrompt = false,
}: {
	questions: readonly Question[];
	answers?: readonly string[] | undefined;
	compact: boolean;
	hideFirstPrompt?: boolean;
}) {
	return (
		<div className={cn(compact ? "space-y-1.5" : "space-y-2")}>
			{questions.map((q, idx) => {
				const prompt = idx === 0 && hideFirstPrompt ? "" : sanitize(q.question).trim();
				const answer = answers?.[idx] ? sanitize(answers[idx]).trim() : "";
				return (
					<div key={idx} className="space-y-0.5">
						{prompt && <p className="whitespace-pre-wrap text-meta text-muted [overflow-wrap:anywhere]">{prompt}</p>}
						{answer && (
							<p className="whitespace-pre-wrap text-ui font-medium text-ink [overflow-wrap:anywhere]" data-question-answer={String(idx)}>
								{answer}
							</p>
						)}
					</div>
				);
			})}
		</div>
	);
}

export function AttentionQuestion({
	item,
	from,
	onResolve,
	lost = false,
	onForget,
	compact = false,
	loading = false,
	loadError = null,
	onRetry,
	shownTitle,
	onDirtyChange,
	onSettled,
	onOpenAgent,
	nodes,
	className,
}: AttentionQuestionProps) {
	const kept = useMessageDrafts()?.answers;
	const [typed, setTyped] = useState<TypedAnswers>(() => kept?.read(ATTENTION_DRAFT_SCOPE, item.itemId) ?? NO_ANSWERS);
	const [busyAction, setBusyAction] = useState<"answer" | "dismiss" | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [lastAction, setLastAction] = useState<"answer" | "dismiss" | null>(null);
	const [confirmDismiss, setConfirmDismiss] = useState(false);
	const [localLostItem, setLocalLostItem] = useState<AttentionItem | null>(null);
	const [submittedOwnAnswers, setSubmittedOwnAnswers] = useState<readonly string[] | null>(null);
	const [copied, setCopied] = useState(false);

	const cardRef = useRef<HTMLDivElement>(null);
	const typedRef = useRef(typed);
	const composingRef = useRef(false);
	const composingWriteRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const itemIdRef = useRef(item.itemId);

	useEffect(() => {
		if (itemIdRef.current === item.itemId) return;
		itemIdRef.current = item.itemId;
		const next = kept?.read(ATTENTION_DRAFT_SCOPE, item.itemId) ?? NO_ANSWERS;
		typedRef.current = next;
		setTyped(next);
		setBusyAction(null);
		setActionError(null);
		setLastAction(null);
		setConfirmDismiss(false);
		setLocalLostItem(null);
		setSubmittedOwnAnswers(null);
		setCopied(false);
	}, [item.itemId, kept]);

	const writeDraft = useCallback(() => {
		clearTimeout(composingWriteRef.current);
		composingWriteRef.current = undefined;
		kept?.write(ATTENTION_DRAFT_SCOPE, item.itemId, typedRef.current);
	}, [item.itemId, kept]);

	const changeDraft = useCallback(
		(next: TypedAnswers) => {
			typedRef.current = next;
			setTyped(next);
			if (!composingRef.current) writeDraft();
			else composingWriteRef.current ??= setTimeout(writeDraft, COMPOSING_WRITE_MS);
		},
		[writeDraft],
	);

	const follow = useCallback(() => {
		const stored = kept?.read(ATTENTION_DRAFT_SCOPE, item.itemId) ?? NO_ANSWERS;
		if (composingRef.current || isWriting(cardRef.current) || JSON.stringify(stored) === JSON.stringify(typedRef.current)) return;
		typedRef.current = stored;
		setTyped(stored);
	}, [item.itemId, kept]);

	useEffect(() => {
		if (!kept) return;
		const stop = kept.all.subscribe(follow);
		return () => {
			stop();
			if (composingWriteRef.current !== undefined) writeDraft();
		};
	}, [follow, kept, writeDraft]);

	useEffect(() => () => clearTimeout(copiedTimerRef.current), []);

	const shownItem = localLostItem ?? item;
	const interactive = isInteractiveQuestionState(shownItem);
	const hasTypedWords = useMemo(
		() => Object.values(typed.answers).some((entry) => entry.otherText.trim().length > 0),
		[typed.answers],
	);
	const matchesRecordedAnswers = useMemo(
		() => !interactive && draftMatchesRecordedAnswers(shownItem, typed.answers),
		[interactive, shownItem, typed.answers],
	);
	useEffect(() => {
		if (!matchesRecordedAnswers || Object.keys(typed.answers).length === 0) return;
		clearTimeout(composingWriteRef.current);
		composingWriteRef.current = undefined;
		typedRef.current = NO_ANSWERS;
		setTyped(NO_ANSWERS);
		kept?.remove(ATTENTION_DRAFT_SCOPE, item.itemId);
	}, [item.itemId, kept, matchesRecordedAnswers, typed.answers]);
	const isLost = lost || localLostItem !== null || (!interactive && hasTypedWords && !matchesRecordedAnswers);
	const wasLostRef = useRef(isLost);
	useEffect(() => {
		const wasLost = wasLostRef.current;
		wasLostRef.current = isLost;
		if (!wasLost && isLost && from !== "chat" && from !== "agent" && typeof cardRef.current?.scrollIntoView === "function") {
			cardRef.current.scrollIntoView({ block: "nearest" });
		}
	}, [from, isLost]);
	const questions = useMemo(() => questionsOfItem(shownItem), [shownItem]);
	const askQuestions = useMemo(() => questions.map(toAskUserQuestion), [questions]);
	const hideFirstPrompt = useMemo(
		() => Boolean(shownTitle && questions[0] && collapseLine(sanitize(questions[0].question)) === collapseLine(sanitize(shownTitle))),
		[questions, shownTitle],
	);

	const currentAnswers = useMemo(
		() => questions.map((q, idx) => normalizedAnswerForQuestion(q, typed.answers[String(idx)])),
		[questions, typed.answers],
	);
	const isOpen = !isLost && interactive;
	const dirty = isOpen && hasTypedWords;

	const isAgentQuestion = shownItem.kind === "agent_question";
	const agentInfo = isAgentQuestion ? shownItem.agent : undefined;
	const agentOnline = resolveQuestionAgentOnline(agentInfo, nodes);
	const agentDisplayName = agentInfo ? sanitize(agentInfo.name).trim() || sanitize(agentInfo.agentId).trim() : "";
	const showMachineOffline = Boolean(agentInfo && agentOnline === false && !isTerminalAttentionState(shownItem.state));
	const agentHeader =
		isAgentQuestion && (agentDisplayName || isOpen || showMachineOffline) ? (
			<div className="flex flex-wrap items-center gap-2 text-meta" data-question-agent-header={shownItem.itemId}>
				{agentDisplayName &&
					(onOpenAgent && agentInfo?.nodeId && agentInfo?.agentId ? (
						<Pressable
							type="button"
							variant="unstyled"
							onClick={() => onOpenAgent(agentInfo.nodeId, agentInfo.agentId)}
							className="min-w-0 truncate text-meta font-medium text-blue hover:underline"
							data-question-agent={`${agentInfo.nodeId}/${agentInfo.agentId}`}
						>
							{agentDisplayName}
						</Pressable>
					) : (
						<span
							className="min-w-0 truncate text-meta font-medium text-muted"
							data-question-agent={agentInfo ? `${agentInfo.nodeId}/${agentInfo.agentId}` : ""}
						>
							{agentDisplayName}
						</span>
					))}
				{isOpen &&
					(shownItem.state === "with_bot" ? (
						<StatusLabel tone="blue" data-question-turn="with_bot">
							With the Bot
						</StatusLabel>
					) : (
						<StatusLabel tone="yellow" data-question-turn="open">
							Waits for you
						</StatusLabel>
					))}
				{showMachineOffline && (
					<StatusLabel tone="neutral" data-question-offline="">
						Machine offline
					</StatusLabel>
				)}
			</div>
		) : null;

	useEffect(() => {
		onDirtyChange?.(dirty);
	}, [dirty, onDirtyChange]);

	useEffect(
		() => () => {
			onDirtyChange?.(false);
		},
		[onDirtyChange],
	);

	if (loading) {
		return (
			<div className={cn("py-1", className)} data-attention-question={item.itemId} data-question-state="loading">
				<SkeletonLines lines={3} />
			</div>
		);
	}

	if (loadError) {
		return (
			<div
				role="alert"
				className={cn("flex flex-wrap items-center justify-between gap-2 text-meta text-red", className)}
				data-attention-question={item.itemId}
				data-question-state="error"
			>
				<span className="min-w-0 [overflow-wrap:anywhere]">{loadError}</span>
				{onRetry && (
					<Button type="button" variant="ghost" size="xs" className="max-sm:h-11 max-sm:px-3" onClick={onRetry} data-question-retry="">
						Retry
					</Button>
				)}
			</div>
		);
	}

	const busy = busyAction !== null;
	const canSubmit = Boolean(onResolve) && !busy && currentAnswers.length === questions.length && currentAnswers.every((a) => a.length > 0);
	const btnSize = compact ? "xs" : "sm";

	const clearDraft = () => {
		clearTimeout(composingWriteRef.current);
		composingWriteRef.current = undefined;
		typedRef.current = NO_ANSWERS;
		setTyped(NO_ANSWERS);
		kept?.remove(ATTENTION_DRAFT_SCOPE, item.itemId);
	};

	const submitAnswer = async () => {
		if (!onResolve || busy) return;
		const answers = questions.map((q, idx) => normalizedAnswerForQuestion(q, typedRef.current.answers[String(idx)]));
		if (answers.length !== questions.length || answers.some((a) => !a)) return;
		setBusyAction("answer");
		setActionError(null);
		setLastAction("answer");
		setSubmittedOwnAnswers(answers);
		try {
			await onResolve(item.itemId, { action: "answer", answers, from });
			clearDraft();
			setSubmittedOwnAnswers(null);
			onSettled?.();
		} catch (error) {
			const winner = extractConflictItem(error);
			if (winner) {
				if (draftMatchesRecordedAnswers(winner, typedRef.current.answers)) {
					clearDraft();
					setSubmittedOwnAnswers(null);
					setActionError(null);
					onSettled?.();
				} else {
					setLocalLostItem(winner);
					setActionError(null);
				}
			} else {
				setActionError(formatResolveError(error));
			}
		} finally {
			setBusyAction(null);
		}
	};

	const performDismiss = async () => {
		if (!onResolve || busy) return;
		setConfirmDismiss(false);
		setBusyAction("dismiss");
		setActionError(null);
		setLastAction("dismiss");
		try {
			await onResolve(item.itemId, item.kind === "agent_question" ? { action: "dismiss", from } : { action: "dismiss" });
			clearDraft();
			setSubmittedOwnAnswers(null);
			onSettled?.();
		} catch (error) {
			const winner = extractConflictItem(error);
			if (winner) {
				setLocalLostItem(winner);
				setActionError(null);
			} else {
				setActionError(formatResolveError(error));
			}
		} finally {
			setBusyAction(null);
		}
	};

	const requestDismiss = () => {
		if (busy) return;
		if (hasTypedWords) {
			setConfirmDismiss(true);
			return;
		}
		void performDismiss();
	};

	const handleForget = () => {
		clearDraft();
		setLocalLostItem(null);
		setSubmittedOwnAnswers(null);
		setActionError(null);
		onForget?.(item.itemId);
		onSettled?.();
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (busy || !canSubmit || event.defaultPrevented) return;
		if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		event.preventDefault();
		void submitAnswer();
	};

	const copyOwnWords = async (text: string) => {
		if (!text) return;
		try {
			await navigator.clipboard?.writeText(text);
			setCopied(true);
			clearTimeout(copiedTimerRef.current);
			copiedTimerRef.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
		} catch {
			// Clipboard unavailable in this context; the text stays selectable in the card.
		}
	};

	// Lost 409 state (or closed elsewhere while unsent words exist): show winner + place + own unsent words with Copy, and Dismiss.
	// Static lost snapshots never refresh delivery, so omit transient "Sending" (`pending`).
	if (isLost) {
		const ownList = currentAnswers.some((a) => a.length > 0)
			? currentAnswers
			: submittedOwnAnswers && submittedOwnAnswers.length > 0
				? submittedOwnAnswers
				: questions.map((_, idx) => typed.answers[String(idx)]?.otherText.trim() ?? "");
		const ownCopyText = formatOwnAnswersForCopy(questions, ownList);
		const delivery = shownItem.delivery === "pending" ? null : deliveryMeta(shownItem.delivery);
		const winnerHasAnswers = Boolean(shownItem.answers && shownItem.answers.length > 0);
		const resolved = shownItem.state === "resolved" || (shownItem.state === "answered" && winnerHasAnswers);
		const place = winnerHasAnswers ? answeredFromLabel(shownItem.answeredFrom) : answeredFromLabel(shownItem.answeredFrom ?? "chat");

		return (
			<div
				ref={cardRef}
				className={cn(compact ? "space-y-2" : "space-y-2.5", className)}
				data-attention-question={shownItem.itemId}
				data-question-state="lost"
			>
				{agentHeader}
				<div role="status" aria-live="polite" className="flex flex-wrap items-center gap-2">
					{resolved ? (
						<StatusLabel tone="yellow" data-question-lost-status="already_answered">
							Already answered
						</StatusLabel>
					) : (
						<StatusLabel tone="neutral" data-question-lost-status={shownItem.state}>
							{shownItem.state === "cancelled" ? "Cancelled" : "Dismissed"}
						</StatusLabel>
					)}
				</div>

				<QuestionAnswersList
					questions={questions}
					answers={winnerHasAnswers ? shownItem.answers : undefined}
					compact={compact}
					hideFirstPrompt={hideFirstPrompt}
				/>

				{resolved && (
					<div className="flex flex-wrap items-center gap-2 text-meta text-muted" data-question-meta="">
						<span data-question-place="">{place}</span>
						{delivery && (
							<StatusLabel tone={delivery.tone} data-question-delivery={shownItem.delivery}>
								{delivery.text}
							</StatusLabel>
						)}
					</div>
				)}

				{ownCopyText && (
					<div className="space-y-1 border-t border-line pt-2" data-question-own-unsent="">
						<div className="flex items-center justify-between gap-2">
							<span className="text-meta font-medium text-muted">Your answer was not sent</span>
							<Button
								type="button"
								variant="secondary"
								size="xs"
								className="max-sm:h-11 max-sm:px-3"
								onClick={() => void copyOwnWords(ownCopyText)}
								data-question-copy=""
							>
								{copied ? "Copied" : "Copy"}
							</Button>
						</div>
						<p className="whitespace-pre-wrap text-ui text-ink [overflow-wrap:anywhere]" data-question-own-words="">
							{ownCopyText}
						</p>
					</div>
				)}

				<div>
					<Button
						type="button"
						variant="ghost"
						size={btnSize}
						className="max-sm:h-11 max-sm:px-3"
						onClick={handleForget}
						data-attention-action="dismiss"
					>
						Dismiss
					</Button>
				</div>
			</div>
		);
	}

	// Closed or in-flight (`answered`) state: each question with its answer, where it was given, delivery, and any unused crossed answer.
	if (!interactive) {
		const isAnsweredInFlight = shownItem.state === "answered";
		const delivery = deliveryMeta(shownItem.delivery ?? (isAnsweredInFlight ? "pending" : undefined));
		const hasAnswers = Boolean(shownItem.answers && shownItem.answers.length > 0);
		const showAnsweredPlace = shownItem.state === "resolved" || (isAnsweredInFlight && hasAnswers);
		const place = hasAnswers ? answeredFromLabel(shownItem.answeredFrom) : answeredFromLabel(shownItem.answeredFrom ?? "chat");
		const unusedAnswers =
			isTerminalAttentionState(shownItem.state) && shownItem.unused?.answers && shownItem.unused.answers.length > 0
				? shownItem.unused.answers
				: undefined;
		const unusedCopyText = unusedAnswers ? formatOwnAnswersForCopy(questions, unusedAnswers) : "";
		const unusedLabel = shownItem.unused?.from === "bot" ? "Bot's answer was not used" : "Your answer was not used";

		return (
			<div
				className={cn(compact ? "space-y-1.5" : "space-y-2", className)}
				data-attention-question={shownItem.itemId}
				data-question-state={shownItem.state}
			>
				{agentHeader}
				<QuestionAnswersList
					questions={questions}
					answers={hasAnswers ? shownItem.answers : undefined}
					compact={compact}
					hideFirstPrompt={hideFirstPrompt}
				/>
				<div className="flex flex-wrap items-center gap-2 text-meta text-muted" data-question-meta="">
					{showAnsweredPlace ? (
						<span data-question-place="">{place}</span>
					) : (
						<span data-question-closed-label="">{shownItem.state === "cancelled" ? "Cancelled" : "Dismissed"}</span>
					)}
					{(showAnsweredPlace || isAnsweredInFlight) && delivery && (
						<StatusLabel tone={delivery.tone} data-question-delivery={shownItem.delivery ?? "pending"}>
							{delivery.text}
						</StatusLabel>
					)}
				</div>
				{unusedCopyText && (
					<div
						className="space-y-1 border-t border-line pt-2"
						data-question-unused={shownItem.unused?.from ?? "owner"}
					>
						<div className="flex items-center justify-between gap-2">
							<span className="text-meta font-medium text-muted" data-question-unused-label="">
								{unusedLabel}
							</span>
							<Button
								type="button"
								variant="secondary"
								size="xs"
								className="max-sm:h-11 max-sm:px-3"
								onClick={() => void copyOwnWords(unusedCopyText)}
								data-question-copy=""
							>
								{copied ? "Copied" : "Copy"}
							</Button>
						</div>
						<p className="whitespace-pre-wrap text-ui text-ink [overflow-wrap:anywhere]" data-question-unused-words="">
							{unusedCopyText}
						</p>
					</div>
				)}
			</div>
		);
	}

	// Open (or `with_bot` for `agent_question`) state: stacked QuestionCards + Send answer & Dismiss.
	return (
		<div
			ref={cardRef}
			className={cn(compact ? "space-y-2" : "space-y-3", className)}
			onKeyDown={handleKeyDown}
			onCompositionStart={() => {
				composingRef.current = true;
			}}
			onCompositionEnd={() => {
				composingRef.current = false;
				writeDraft();
			}}
			data-attention-question={shownItem.itemId}
			data-question-state={shownItem.state}
		>
			{agentHeader}
			<div className={cn(compact ? "space-y-2.5" : "space-y-3")}>
				{askQuestions.map((question, idx) => (
					<QuestionCard
						key={question.id}
						question={question}
						draft={typed.answers[question.id] ?? EMPTY_QUESTION_DRAFT}
						onDraftChange={(next) => {
							changeDraft({ ...typedRef.current, answers: { ...typedRef.current.answers, [question.id]: next } });
						}}
						disabled={busy}
						hidePrompt={idx === 0 && hideFirstPrompt}
						className="bg-transparent px-0 py-0"
					/>
				))}
			</div>

			{onResolve && (
				<div className="flex flex-wrap items-center gap-1.5">
					<Button
						type="button"
						variant="default"
						size={btnSize}
						className="max-sm:h-11 max-sm:px-3"
						disabled={!canSubmit}
						aria-busy={busyAction === "answer"}
						onClick={() => void submitAnswer()}
						data-attention-action="answer"
					>
						Send answer
					</Button>
					<Button
						type="button"
						variant="ghost"
						size={btnSize}
						className="max-sm:h-11 max-sm:px-3"
						disabled={busy}
						aria-busy={busyAction === "dismiss"}
						onClick={requestDismiss}
						data-attention-action="dismiss"
					>
						Dismiss
					</Button>
				</div>
			)}

			{actionError && (
				<div
					role="alert"
					className="flex flex-wrap items-center justify-between gap-2 text-meta text-red"
					data-attention-error={shownItem.itemId}
				>
					<span className="min-w-0 [overflow-wrap:anywhere]">{actionError}</span>
					{onResolve && (
						<Button
							type="button"
							variant="ghost"
							size="xs"
							className="max-sm:h-11 max-sm:px-3"
							disabled={busy}
							onClick={() => void (lastAction === "dismiss" ? performDismiss() : submitAnswer())}
							data-question-retry=""
						>
							Retry
						</Button>
					)}
				</div>
			)}

			{confirmDismiss && (
				<ConfirmDialog
					title="Discard your answer?"
					confirmLabel="Dismiss"
					label="confirm-dismiss-question"
					onCancel={() => setConfirmDismiss(false)}
					onConfirm={() => void performDismiss()}
				/>
			)}
		</div>
	);
}
