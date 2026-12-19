import type { ReactNode } from "react";
import { Icon } from "../../components/icons";
import type { ToolCall, ToolResultMessage } from "../../lib/types";
import { ToolCardOutputSection, ToolCardStatusBadge } from "./card";
import { args, PendingResult, resultText, type ToolRenderProps } from "./shared";

interface AskQuestionArg {
	id?: string;
	header?: string;
	prompt?: string;
	options?: Array<{ id?: string; label?: string } | string>;
}

interface AskAnswerDetail {
	questionId?: string;
	header?: string;
	prompt?: string;
	selected?: Array<{ id?: string; label?: string }>;
	otherText?: string;
}

function readQuestions(call: ToolCall): AskQuestionArg[] {
	const raw = args(call).questions;
	if (!Array.isArray(raw)) return [];
	return raw.filter((item): item is AskQuestionArg => Boolean(item) && typeof item === "object");
}

function readAskDetails(result: ToolResultMessage | undefined): {
	status?: string;
	summary?: string;
	answers?: AskAnswerDetail[];
	note?: string;
} {
	if (!result?.details || typeof result.details !== "object") return {};
	return result.details as { status?: string; summary?: string; answers?: AskAnswerDetail[]; note?: string };
}

export function askUserSummary(call: ToolCall): string | undefined {
	const raw = args(call);
	if (typeof raw.title === "string" && raw.title.trim()) return raw.title.trim();
	const questions = readQuestions(call);
	if (questions.length === 1 && typeof questions[0]?.prompt === "string" && questions[0].prompt.trim()) {
		return questions[0].prompt.trim();
	}
	if (questions.length > 0) {
		return `${questions.length} ${questions.length === 1 ? "question" : "questions"}`;
	}
	return undefined;
}

export function askUserMetric(_call: ToolCall, result?: ToolResultMessage): ReactNode {
	if (!result) return null;
	if (result.isError) return <span className="font-medium text-red">error</span>;
	const details = readAskDetails(result);
	if (details.status === "cancelled") return <span className="text-subtle">dismissed</span>;
	if (details.status === "answered") return <span className="text-green">answered</span>;
	return null;
}

export function AskUserTool({ call, result }: ToolRenderProps) {
	const rawArgs = args(call);
	const title = typeof rawArgs.title === "string" && rawArgs.title.trim() ? rawArgs.title.trim() : "Questions";
	const questions = readQuestions(call);
	const details = readAskDetails(result);
	const rawText = result ? resultText(result) : "";
	const structuredAnswers = Array.isArray(details.answers) ? details.answers : undefined;
	const isCancelled = details.status === "cancelled";

	const customAnswerBody =
		structuredAnswers && structuredAnswers.length > 0 ? (
			<div className="divide-y divide-line/60" data-ask-tool-answers="">
				{structuredAnswers.map((ans, idx) => {
					const selectedLabels = (ans.selected ?? []).map((s) => s.label || s.id).filter(Boolean);
					const values = [...selectedLabels, ...(ans.otherText ? [ans.otherText] : [])];
					return (
						<div key={ans.questionId ?? idx} className="flex items-start justify-between gap-3 py-1.5 first:pt-0 last:pb-0">
							<span className="min-w-0 text-[12px] text-muted">
								{ans.header ? <span className="font-medium text-ink">{ans.header}</span> : ans.prompt}
							</span>
							<span className="shrink-0 font-mono text-[12px] text-ink">
								{values.length > 0 ? values.join(", ") : <span className="italic text-subtle">skipped</span>}
							</span>
						</div>
					);
				})}
				{details.note && (
					<div className="pt-1.5 text-[11px] italic text-muted">Note: “{details.note}”</div>
				)}
			</div>
		) : undefined;

	return (
		<div className="overflow-hidden rounded-[6px] border border-line bg-page" data-ask-tool-card="">
			<div className="flex min-h-[28px] items-center justify-between gap-2 border-b border-line/80 bg-sidebar/70 px-2.5 py-1">
				<div className="flex min-w-0 items-center gap-1.5">
					<Icon name="message" size={11} className="shrink-0 text-blue" />
					<span className="truncate font-sans text-[11px] font-medium text-ink">{title}</span>
					{questions.length > 0 && (
						<span className="shrink-0 font-mono text-[11px] text-subtle tnum">
							· {questions.length} {questions.length === 1 ? "question" : "questions"}
						</span>
					)}
				</div>
			</div>

			{questions.length > 0 && (
				<div className="divide-y divide-line/60 px-3 py-1">
					{questions.map((q, idx) => (
						<div key={q.id ?? idx} className="flex items-baseline gap-2 py-1.5 text-[12px]">
							{questions.length > 1 && (
								<span className="w-4 shrink-0 font-mono text-[11px] text-subtle tnum">{idx + 1}.</span>
							)}
							<span className="min-w-0 flex-1 text-ink">
								{q.header && <span className="mr-1.5 font-medium text-muted">{q.header} ·</span>}
								{q.prompt}
							</span>
						</div>
					))}
				</div>
			)}

			{!result ? (
				<div className="border-t border-line/80 bg-sidebar/35 px-3 py-2">
					<PendingResult />
				</div>
			) : (
				<ToolCardOutputSection
					title="Response"
					output={rawText}
					isError={result.isError}
					errorTitle="Ask user failed"
					metaLabel={isCancelled ? "Dismissed" : undefined}
					statusBadge={
						!result.isError && !isCancelled ? (
							<ToolCardStatusBadge tone="green" label="answered" />
						) : undefined
					}
					customBody={customAnswerBody}
					attrPrefix="mcp"
				/>
			)}
		</div>
	);
}
