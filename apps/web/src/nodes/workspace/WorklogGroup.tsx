import { ChevronRight } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CodeBlock, OutputBlock } from "../../components/code";
import { StreamingMarkdown } from "../../components/StreamingMarkdown";
import { cx } from "../../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui-shadcn/collapsible";
import { formatCount } from "../../lib/format";
import type { ImageContent, TextContent, ToolCall, ToolResultMessage } from "../../lib/types";
import { editDiffCounts, findToolRenderer, parseToolName } from "../../session/tools/registry";
import { ToolErrorCallout } from "../../session/tools/shared";
import { formatSpan } from "../../trace/format";
import {
	sanitize, type AgentAttachEntry, type AgentImage, type OversizedSessionEntryStub,
	type PendingAgentUIRequest, type SessionEntryRecord,
} from "../contract";
import { StatusGlyph, type PaneMark } from "./status";

export type WorklogStepKind = "thinking" | "tool";
export type WorklogStepStatus = "running" | "done" | "error";

export interface WorklogStep {
	id: string;
	kind: WorklogStepKind;
	entryId: string;
	resultEntryId?: string;
	toolCallId?: string;
	toolName?: string;
	verb: string;
	summary: string;
	thinkingText?: string;
	argsObject?: Record<string, unknown>;
	argsText?: string;
	resultText?: string;
	resultContent?: Array<TextContent | ImageContent>;
	resultDetails?: unknown;
	durationMs?: number;
	thinkingDurationMs?: number;
	thinkingTokens?: number;
	diffStats?: { added: number; removed: number };
	startedAt?: number;
	finishedAt?: number;
	status: WorklogStepStatus;
}

export interface WorklogBlock {
	kind: "worklog";
	id: string;
	steps: WorklogStep[];
	entryIds: string[];
	firstEntryId: string;
	lastEntryId: string;
	errorCount: number;
	hasPending: boolean;
	thinkingCount?: number;
	toolCount?: number;
	thinkingDurationMs?: number;
	toolDurationMs?: number;
	diffAdded?: number;
	diffRemoved?: number;
}

export interface AssistantProseItem { kind: "assistant"; id: string; entry: SessionEntryRecord; text: string; images: AgentImage[] }
export interface PassthroughEntryItem { kind: "entry"; id: string; entry: AgentAttachEntry }

export interface ApprovalResolutionItem {
	kind: "approval_resolution";
	id: string;
	entryId: string;
	entry: SessionEntryRecord;
	requestId: string;
	method: PendingAgentUIRequest["method"];
	title: string;
	outcomeTone: "positive" | "neutral" | "negative";
	decisionLabel: string;
	summary?: string;
	note?: string;
	path?: string;
	tool?: "edit" | "write";
	resolvedAt: number;
}

export type TranscriptGroupItem = WorklogBlock | AssistantProseItem | ApprovalResolutionItem | PassthroughEntryItem;

const APPROVAL_RESOLUTION_METHODS: ReadonlySet<PendingAgentUIRequest["method"]> = new Set([
	"select", "confirm", "input", "editor", "diff_review", "findings_picker", "herder_review",
]);
const APPROVAL_OUTCOME_TONES: ReadonlySet<ApprovalResolutionItem["outcomeTone"]> = new Set(["positive", "neutral", "negative"]);
const SUMMARY_TRIGGER_CLASS =
	"group/wl -ml-1.5 inline-flex max-w-full min-h-[24px] items-center gap-2 rounded-[5px] px-1.5 py-0.5 text-left text-[12px] text-subtle outline-none transition-colors duration-100 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";
const STEP_TRIGGER_CLASS =
	"flex min-h-[24px] w-full items-center gap-2 rounded-[4px] px-1.5 text-left text-[12px] outline-none transition-colors duration-100 hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent";
const WORKLOG_PANEL_CLASS = "ml-[5px] border-l border-line py-1 pl-3.5";
const THINKING_FOLLOW_THRESHOLD_PX = 24;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const isOversizedStub = (entry: AgentAttachEntry): entry is OversizedSessionEntryStub => "oversized" in entry && entry.oversized === true;
const finiteNonNegative = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const cleanString = (value: unknown): string | undefined =>
	typeof value === "string" ? sanitize(value).trim() || undefined : undefined;

function parseEpochMs(value: unknown): number | undefined {
	const num = finiteNonNegative(value);
	if (num !== undefined) return num;
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function truncateLine(text: string, max = 88): string {
	const collapsed = (text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "").replace(/\s+/g, " ").trim();
	return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

function firstStringField(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (!record) return undefined;
	for (const key of keys) {
		const clean = cleanString(record[key]);
		if (clean) return clean;
	}
	return undefined;
}

function formatArgsText(args: unknown): string | undefined {
	if (args == null) return undefined;
	if (typeof args === "string") return args.trim() || undefined;
	try {
		const serialized = JSON.stringify(args, null, 2);
		return serialized && serialized !== "{}" ? serialized : undefined;
	} catch {
		return undefined;
	}
}

function parseArgsObject(args: unknown): Record<string, unknown> | undefined {
	if (typeof args === "string") {
		try { return asRecord(JSON.parse(args)); } catch { return undefined; }
	}
	return asRecord(args);
}

/** Parses a persisted `pika.approval_resolution` (`v: 1`) custom session entry into an `ApprovalResolutionItem`. */
export function parseApprovalResolutionEntry(rec: SessionEntryRecord): ApprovalResolutionItem | undefined {
	if (rec.type !== "custom" || rec.customType !== "pika.approval_resolution") return undefined;
	const data = asRecord(rec.data);
	const outcome = data?.v === 1 ? asRecord(data.outcome) : undefined;
	const requestId = cleanString(data?.requestId);
	const decisionLabel = cleanString(outcome?.decisionLabel);
	const rawTone = outcome?.tone;
	if (!data || !outcome || !requestId || !decisionLabel) return undefined;
	if (typeof rawTone !== "string" || !APPROVAL_OUTCOME_TONES.has(rawTone as ApprovalResolutionItem["outcomeTone"])) return undefined;

	const rawMethod = data.method;
	const method: PendingAgentUIRequest["method"] =
		typeof rawMethod === "string" && APPROVAL_RESOLUTION_METHODS.has(rawMethod as PendingAgentUIRequest["method"])
			? (rawMethod as PendingAgentUIRequest["method"])
			: "confirm";
	const path = cleanString(data.path);
	const tool = data.tool === "edit" || data.tool === "write" ? data.tool : undefined;
	const summary = cleanString(outcome.summary) ?? path;
	const note = cleanString(outcome.note);

	return {
		kind: "approval_resolution", id: rec.id, entryId: rec.id, entry: rec, requestId, method,
		title: cleanString(data.title) ?? "Approval request", outcomeTone: rawTone as ApprovalResolutionItem["outcomeTone"], decisionLabel,
		...(summary ? { summary } : {}), ...(note ? { note } : {}), ...(path ? { path } : {}), ...(tool ? { tool } : {}),
		resolvedAt: finiteNonNegative(data.resolvedAt) ?? 0,
	};
}

type ToolKind = "read" | "edit" | "write" | "shell" | "grep" | "find" | "web_search" | "fetch" | "browser" | "desktop" | "delegate";

const TOOL_KIND_MAP: ReadonlyMap<string, ToolKind> = new Map(
	(
		[
			["read", ["read", "read_file", "view_file", "cat"]],
			["edit", ["edit", "edit_file", "multi_edit", "replace_file_content", "patch"]],
			["write", ["write", "write_file", "create_file"]],
			["shell", ["bash", "shell", "run_command", "exec", "terminal"]],
			["grep", ["grep", "rg", "ripgrep", "search", "grep_search", "find_in_files", "ffgrep", "multi_grep", "fff-multi-grep"]],
			["find", ["find", "fffind", "find_files", "glob", "ls", "list_dir", "find_by_name"]],
			["web_search", ["web_search", "search_web"]],
			["fetch", ["fetch", "web_fetch", "read_url"]],
			["browser", ["agent_browser", "browser"]],
			["desktop", ["agent_desktop"]],
			["delegate", ["subagent", "invoke_subagent", "delegate"]],
		] as const
	).flatMap(([kind, names]) => names.map((name) => [name, kind] as const)),
);

/** Extracts a concise verb + 1-line target summary from a tool call name and arguments. */
export function summarizeToolCall(rawName: string, rawArgs: unknown): { verb: string; summary: string } {
	const name = sanitize(rawName).trim() || "tool";
	const args = parseArgsObject(rawArgs);
	const path = firstStringField(args, ["path", "file_path", "filePath", "file", "target", "dir", "directory"]);
	const command = firstStringField(args, ["command", "cmd", "script"]);
	const pattern = firstStringField(args, ["pattern", "query", "regex", "search", "text"]);
	const url = firstStringField(args, ["url", "href"]);
	const rawStringArg = typeof rawArgs === "string" ? sanitize(rawArgs) : "";

	switch (TOOL_KIND_MAP.get(name.toLowerCase())) {
		case "read": {
			let target = path ?? "";
			if (args && target) {
				const start = typeof args.offset === "number" ? args.offset : typeof args.startLine === "number" ? args.startLine : undefined;
				const end = typeof args.endLine === "number" ? args.endLine : start !== undefined && typeof args.limit === "number" ? start + args.limit - 1 : undefined;
				if (start !== undefined) target += end !== undefined ? `:${start}-${end}` : `:${start}`;
			}
			return { verb: "Read", summary: truncateLine(target) };
		}
		case "edit": return { verb: "Edited", summary: truncateLine(path ?? "") };
		case "write": return { verb: "Wrote", summary: truncateLine(path ?? "") };
		case "shell": return { verb: "Ran", summary: truncateLine(command ?? rawStringArg) };
		case "grep": {
			const patterns = Array.isArray(args?.patterns) ? args.patterns.filter((p): p is string => typeof p === "string") : [];
			const effectivePattern = pattern ?? (patterns.length > 0 ? patterns.join(" | ") : undefined);
			const scope = path ?? firstStringField(args, ["constraints"]);
			return { verb: "Searched", summary: truncateLine(effectivePattern ? (scope ? `${effectivePattern} in ${scope}` : effectivePattern) : (scope ?? "")) };
		}
		case "find": return { verb: "Found", summary: truncateLine(pattern ?? path ?? "") };
		case "web_search": return { verb: "Searched web", summary: truncateLine(pattern ?? url ?? "") };
		case "fetch": return { verb: "Fetched", summary: truncateLine(url ?? "") };
		case "browser":
		case "desktop": {
			const argv = Array.isArray(args?.argv) ? args.argv.filter((a): a is string => typeof a === "string").join(" ") : undefined;
			return { verb: name.toLowerCase() === "agent_desktop" ? "Desktop" : "Browser", summary: truncateLine(argv || firstStringField(args, ["action", "command", "url", "selector"]) || "") };
		}
		case "delegate": return { verb: "Delegated", summary: truncateLine(firstStringField(args, ["task", "prompt", "name", "agent", "role"]) ?? "") };
	}

	const renderer = findToolRenderer(name);
	if (renderer.id !== "generic" && args) {
		const toolSummary = renderer.summary?.({ type: "toolCall", id: "summary", name, arguments: args });
		if (toolSummary) return { verb: renderer.label ? renderer.label(parseToolName(name)) : name, summary: truncateLine(toolSummary) };
	}

	return {
		verb: name,
		summary: truncateLine(path ?? command ?? pattern ?? url ?? firstStringField(args, ["name", "id", "title", "message", "label", "room", "topic"]) ?? rawStringArg),
	};
}

function extractMessageContent(content: unknown) {
	const thinkingBlocks: Array<{ thinking: string; durationMs?: number; tokens?: number }> = [];
	const images: AgentImage[] = [];
	const toolCalls: Array<{ id: string; name: string; args?: unknown }> = [];
	if (typeof content === "string") return { text: content, thinkingBlocks, images, toolCalls };
	if (!Array.isArray(content)) return { text: "", thinkingBlocks, images, toolCalls };

	const textParts: string[] = [];
	for (const block of content) {
		const item = asRecord(block);
		if (!item) continue;
		if (item.type === "text" && typeof item.text === "string") {
			textParts.push(item.text);
		} else if (item.type === "thinking" && typeof item.thinking === "string" && item.thinking.trim()) {
			const durationMs = finiteNonNegative(item.durationMs);
			const tokens = finiteNonNegative(item.tokens) ?? finiteNonNegative(item.thinkingTokens);
			thinkingBlocks.push({ thinking: item.thinking.trim(), ...(durationMs !== undefined ? { durationMs } : {}), ...(tokens !== undefined ? { tokens } : {}) });
		} else if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
			images.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else if (item.type === "toolCall" && typeof item.name === "string") {
			toolCalls.push({ id: typeof item.id === "string" && item.id ? item.id : `tc-${toolCalls.length}`, name: sanitize(item.name), args: item.arguments ?? item.args });
		}
	}
	return { text: textParts.join(""), thinkingBlocks, images, toolCalls };
}

function extractToolResultContent(content: unknown): { text: string; blocks: Array<TextContent | ImageContent> } {
	if (typeof content === "string") return { text: content, blocks: content ? [{ type: "text", text: content }] : [] };
	if (!Array.isArray(content)) return { text: "", blocks: [] };
	const parts: string[] = [];
	const blocks: Array<TextContent | ImageContent> = [];
	for (const block of content) {
		const item = asRecord(block);
		if (!item) continue;
		if (item.type === "text" && typeof item.text === "string") {
			parts.push(item.text);
			blocks.push({ type: "text", text: item.text });
		} else if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
			blocks.push({ type: "image", data: item.data, mimeType: item.mimeType, ...(typeof item.src === "string" ? { src: item.src } : {}) });
		}
	}
	return { text: parts.join("\n"), blocks };
}

/** Adapts a `WorklogStep` into the shared `session/tools/registry` `ToolCall` + `ToolResultMessage` shapes. */
export function stepToToolRenderProps(step: WorklogStep): { call: ToolCall; result?: ToolResultMessage } {
	const name = step.toolName || step.verb || "tool";
	const call: ToolCall = { type: "toolCall", id: step.toolCallId || step.id, name, arguments: step.argsObject ?? parseArgsObject(step.argsText) ?? {} };
	const hasResult =
		step.status !== "running" ||
		step.resultEntryId !== undefined ||
		step.resultText !== undefined ||
		(step.resultContent !== undefined && step.resultContent.length > 0) ||
		step.resultDetails !== undefined;
	if (!hasResult) return { call };

	const content: Array<TextContent | ImageContent> =
		step.resultContent && step.resultContent.length > 0
			? step.resultContent
			: step.resultText !== undefined
				? [{ type: "text", text: step.resultText }]
				: [];

	return {
		call,
		result: {
			role: "toolResult", toolCallId: call.id, toolName: name, content,
			...(step.resultDetails !== undefined ? { details: step.resultDetails } : {}),
			isError: step.status === "error", timestamp: step.finishedAt ?? 0,
		},
	};
}

function computeStepDiffStats(name: string, argsObject: Record<string, unknown> | undefined) {
	if (!argsObject) return undefined;
	const lower = name.toLowerCase();
	if (lower !== "edit" && lower !== "edit_file" && lower !== "multi_edit" && lower !== "multiedit") return undefined;
	return editDiffCounts({ type: "toolCall", id: "diff", name, arguments: argsObject });
}

function summarizeWorklogSteps(steps: readonly WorklogStep[]) {
	let thinkingCount = 0, toolCount = 0, thinkingDurationTotal = 0, toolDurationTotal = 0, diffAdded = 0, diffRemoved = 0;
	let hasThinkingDuration = false, hasToolDuration = false;

	for (const step of steps) {
		if (step.kind === "thinking") {
			thinkingCount += 1;
			const dur = finiteNonNegative(step.thinkingDurationMs ?? step.durationMs);
			if (dur !== undefined) { thinkingDurationTotal += dur; hasThinkingDuration = true; }
		} else {
			toolCount += 1;
			const dur = finiteNonNegative(step.durationMs);
			if (dur !== undefined) { toolDurationTotal += dur; hasToolDuration = true; }
			const diff = step.diffStats ?? (step.toolName ? computeStepDiffStats(step.toolName, step.argsObject ?? parseArgsObject(step.argsText)) : undefined);
			if (diff) { diffAdded += diff.added; diffRemoved += diff.removed; }
		}
	}

	return {
		thinkingCount, toolCount,
		thinkingDurationMs: hasThinkingDuration ? thinkingDurationTotal : undefined,
		toolDurationMs: hasToolDuration ? toolDurationTotal : undefined,
		diffAdded, diffRemoved,
	};
}

function resolveWorklogStats(block: WorklogBlock) {
	if (block.thinkingCount !== undefined && block.toolCount !== undefined && block.diffAdded !== undefined && block.diffRemoved !== undefined) {
		return {
			thinkingCount: block.thinkingCount, toolCount: block.toolCount,
			thinkingDurationMs: block.thinkingDurationMs, toolDurationMs: block.toolDurationMs,
			diffAdded: block.diffAdded, diffRemoved: block.diffRemoved,
		};
	}
	return summarizeWorklogSteps(block.steps);
}

function finalizeWorklog(draft: { steps: WorklogStep[]; entryIds: string[] }): WorklogBlock {
	let errorCount = 0;
	let hasPending = false;
	for (const step of draft.steps) {
		if (step.status === "error") errorCount += 1;
		else if (step.status === "running") hasPending = true;
	}
	const stats = summarizeWorklogSteps(draft.steps);
	const firstEntryId = draft.entryIds[0] ?? draft.steps[0]?.entryId ?? "worklog";
	const lastEntryId = draft.entryIds[draft.entryIds.length - 1] ?? firstEntryId;
	return {
		kind: "worklog", id: `worklog:${firstEntryId}`, steps: draft.steps, entryIds: draft.entryIds, firstEntryId, lastEntryId,
		errorCount, hasPending, thinkingCount: stats.thinkingCount, toolCount: stats.toolCount,
		...(stats.thinkingDurationMs !== undefined ? { thinkingDurationMs: stats.thinkingDurationMs } : {}),
		...(stats.toolDurationMs !== undefined ? { toolDurationMs: stats.toolDurationMs } : {}),
		diffAdded: stats.diffAdded, diffRemoved: stats.diffRemoved,
	};
}

/** Groups consecutive thinking blocks, tool calls, and matching tool results into `WorklogBlock` items. */
export function groupTranscriptEntries(entries: readonly AgentAttachEntry[]): TranscriptGroupItem[] {
	const items: TranscriptGroupItem[] = [];
	let openWorklog: { steps: WorklogStep[]; entryIds: string[] } | null = null;
	const deferredAfterWorklog: ApprovalResolutionItem[] = [];

	const ensureWorklog = () => (openWorklog ??= { steps: [], entryIds: [] });
	const hasOpenSteps = () => (openWorklog?.steps.length ?? 0) > 0;
	const recordEntryId = (wl: { entryIds: string[] }, id: string) => {
		if (wl.entryIds[wl.entryIds.length - 1] !== id) wl.entryIds.push(id);
	};
	const flushWorklog = () => {
		if (openWorklog && openWorklog.steps.length > 0) items.push(finalizeWorklog(openWorklog));
		openWorklog = null;
		if (deferredAfterWorklog.length > 0) items.push(...deferredAfterWorklog.splice(0));
	};
	const pushPassthrough = (entry: AgentAttachEntry) => { flushWorklog(); items.push({ kind: "entry", id: entry.id, entry }); };

	for (const entry of entries) {
		if (isOversizedStub(entry)) { pushPassthrough(entry); continue; }
		const rec = entry as SessionEntryRecord;
		if (rec.type === "compaction") { pushPassthrough(rec); continue; }

		const approvalResolution = parseApprovalResolutionEntry(rec);
		if (approvalResolution) {
			if (hasOpenSteps()) deferredAfterWorklog.push(approvalResolution);
			else items.push(approvalResolution);
			continue;
		}

		const msg = asRecord(rec.message);
		const role = typeof msg?.role === "string" ? msg.role : rec.type;
		if (role === "user") { pushPassthrough(rec); continue; }

		if (role === "assistant") {
			const { text, thinkingBlocks, images, toolCalls } = extractMessageContent(msg?.content);
			const callTime = parseEpochMs(msg?.timestamp) ?? parseEpochMs(rec.timestamp);
			const usage = asRecord(msg?.usage);
			const msgThinkingDuration = finiteNonNegative(msg?.thinkingDurationMs) ?? finiteNonNegative(msg?.thinkingMs);
			const msgThinkingTokens =
				finiteNonNegative(usage?.thinking) ?? finiteNonNegative(usage?.thinkingTokens) ??
				finiteNonNegative(usage?.reasoningTokens) ?? finiteNonNegative(msg?.thinkingTokens);

			if (thinkingBlocks.length > 0) {
				const wl = ensureWorklog();
				recordEntryId(wl, rec.id);
				thinkingBlocks.forEach((tb, idx) => {
					const thinkingDurationMs = tb.durationMs ?? (idx === 0 ? msgThinkingDuration : undefined);
					const thinkingTokens = tb.tokens ?? (idx === 0 ? msgThinkingTokens : undefined);
					wl.steps.push({
						id: `${rec.id}:thinking:${idx}`, kind: "thinking", entryId: rec.id, verb: "Thought",
						summary: truncateLine(tb.thinking) || "Reasoning", thinkingText: tb.thinking,
						...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
						...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
						status: "done",
					});
				});
			}

			if (text.trim().length > 0 || images.length > 0) {
				flushWorklog();
				items.push({ kind: "assistant", id: rec.id, entry: rec, text, images });
			}

			if (toolCalls.length > 0) {
				const wl = ensureWorklog();
				recordEntryId(wl, rec.id);
				toolCalls.forEach((tc, idx) => {
					const { verb, summary } = summarizeToolCall(tc.name, tc.args);
					const argsObject = parseArgsObject(tc.args);
					const argsText = formatArgsText(tc.args);
					const diffStats = computeStepDiffStats(tc.name, argsObject);
					wl.steps.push({
						id: `${rec.id}:tool:${tc.id || idx}`, kind: "tool", entryId: rec.id, toolCallId: tc.id, toolName: tc.name, verb, summary,
						...(argsObject ? { argsObject } : {}), ...(argsText ? { argsText } : {}),
						...(diffStats ? { diffStats } : {}), ...(callTime !== undefined ? { startedAt: callTime } : {}),
						status: "running",
					});
				});
			}
			continue;
		}

		if (role === "toolResult") {
			const toolCallId = typeof msg?.toolCallId === "string" ? msg.toolCallId : typeof msg?.tool_call_id === "string" ? msg.tool_call_id : undefined;
			const toolName = sanitize(typeof msg?.toolName === "string" ? msg.toolName : typeof msg?.name === "string" ? msg.name : "tool");
			const isError = msg?.isError === true;
			const { text: resultText, blocks: resultContent } = extractToolResultContent(msg?.content);
			const resultDetails = msg?.details;
			const resultTime = parseEpochMs(msg?.timestamp) ?? parseEpochMs(rec.timestamp);
			const explicitDuration =
				finiteNonNegative(msg?.durationMs) ?? finiteNonNegative((rec as Record<string, unknown>).durationMs) ?? finiteNonNegative(asRecord(resultDetails)?.durationMs);

			const wl = ensureWorklog();
			recordEntryId(wl, rec.id);

			const matched =
				(toolCallId && wl.steps.find((s) => s.kind === "tool" && s.toolCallId === toolCallId && s.resultEntryId === undefined)) ||
				wl.steps.find((s) => s.kind === "tool" && s.resultEntryId === undefined && s.toolName?.toLowerCase() === toolName.toLowerCase());

			if (matched) {
				matched.resultEntryId = rec.id;
				matched.status = isError ? "error" : "done";
				if (resultText) matched.resultText = resultText;
				if (resultContent.length > 0) matched.resultContent = resultContent;
				if (resultDetails !== undefined) matched.resultDetails = resultDetails;
				if (resultTime !== undefined) matched.finishedAt = resultTime;
				const dur = explicitDuration ?? (matched.startedAt !== undefined && resultTime !== undefined && resultTime >= matched.startedAt ? resultTime - matched.startedAt : undefined);
				if (dur !== undefined) matched.durationMs = dur;
			} else {
				wl.steps.push({
					id: `${rec.id}:result`, kind: "tool", entryId: rec.id, resultEntryId: rec.id,
					...(toolCallId ? { toolCallId } : {}), toolName, verb: summarizeToolCall(toolName, undefined).verb,
					summary: isError ? truncateLine(resultText) || "Error" : "",
					...(resultText ? { resultText } : {}), ...(resultContent.length > 0 ? { resultContent } : {}),
					...(resultDetails !== undefined ? { resultDetails } : {}),
					...(explicitDuration !== undefined ? { durationMs: explicitDuration } : {}),
					...(resultTime !== undefined ? { finishedAt: resultTime } : {}),
					status: isError ? "error" : "done",
				});
			}
			continue;
		}

		if (!openWorklog) items.push({ kind: "entry", id: rec.id, entry: rec });
	}

	flushWorklog();
	return items;
}

export function hasVisibleTranscriptItems(items: readonly TranscriptGroupItem[]): boolean {
	return items.some((item) => {
		if (item.kind !== "entry" || isOversizedStub(item.entry)) return true;
		const rec = item.entry as SessionEntryRecord;
		return rec.type === "compaction" || asRecord(rec.message)?.role === "user";
	});
}

export function collectWorklogKeys(block: WorklogBlock, handoffKeys?: ReadonlyMap<string, string>): string[] {
	const keys = [block.id];
	if (handoffKeys && handoffKeys.size > 0) {
		for (const entryId of block.entryIds) {
			const liveKey = handoffKeys.get(entryId);
			if (liveKey && !keys.includes(liveKey)) keys.push(liveKey);
		}
	}
	return keys;
}

export function resolveWorklogTurnKey(block: WorklogBlock, handoffKeys?: ReadonlyMap<string, string>): string {
	if (handoffKeys && handoffKeys.size > 0) {
		for (const entryId of block.entryIds) {
			const liveKey = handoffKeys.get(entryId);
			if (liveKey) return liveKey;
		}
	}
	return block.id;
}

function ChevronGlyph({ open, size = 10 }: { open: boolean; size?: number }) {
	return (
		<ChevronRight
			size={size}
			strokeWidth={1.6}
			aria-hidden="true"
			className={cx("shrink-0 text-subtle transition-transform duration-(--dur-micro) ease-(--ease-standard) motion-reduce:transition-none", open && "rotate-90")}
		/>
	);
}

const stepPaneMark = (step: WorklogStep, isLive: boolean): PaneMark =>
	step.status === "error" ? "error" : step.status === "running" ? (isLive ? "working" : "exited") : "done";

function stepLivePreview(step: WorklogStep): string {
	if (step.kind === "thinking") return step.summary;
	const { call } = stepToToolRenderProps(step);
	const renderer = findToolRenderer(call.name);
	const label = renderer.label ? renderer.label(parseToolName(call.name)) : step.toolName || step.verb;
	const summary = renderer.summary?.(call) ?? step.summary;
	return summary ? `${label} ${summary}` : label;
}

function ThinkingScrollBody({ text, open, isLive }: { text: string; open: boolean; isLive: boolean }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const pinnedRef = useRef(true);
	const prevOpenRef = useRef(false);

	const handleScroll = useCallback(() => {
		const el = scrollRef.current;
		if (el) pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= THINKING_FOLLOW_THRESHOLD_PX;
	}, []);

	useLayoutEffect(() => {
		const wasOpen = prevOpenRef.current;
		prevOpenRef.current = open;
		if (!open || !isLive) return;
		if (!wasOpen) pinnedRef.current = true;
		if (!pinnedRef.current || !scrollRef.current) return;
		scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
		if (!wasOpen && typeof requestAnimationFrame === "function") {
			const rafId = requestAnimationFrame(() => {
				if (scrollRef.current && pinnedRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
			});
			return () => cancelAnimationFrame(rafId);
		}
	}, [open, isLive, text]);

	useEffect(() => {
		const scrollEl = scrollRef.current;
		if (!open || !isLive || !scrollEl || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => {
			if (pinnedRef.current && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
		});
		ro.observe(scrollEl);
		if (contentRef.current) ro.observe(contentRef.current);
		return () => ro.disconnect();
	}, [open, isLive]);

	return (
		<div ref={scrollRef} onScroll={handleScroll} data-thinking-scroll="" className="max-h-72 overflow-auto pr-1 select-text">
			<div ref={contentRef}>
				<StreamingMarkdown text={text} streaming={isLive} showCursor={false} className="prose-thinking" />
			</div>
		</div>
	);
}

function useControllableOpen(
	controlled: boolean | undefined, defaultOpen: boolean, onOpenChange?: (open: boolean) => void,
	turnKey?: string, onToggleExpanded?: (turnKey: string, expanded: boolean) => void,
) {
	const [uncontrolled, setUncontrolled] = useState(defaultOpen);
	const isControlled = controlled !== undefined;
	const open = isControlled ? controlled : uncontrolled;
	const handleOpenChange = (next: boolean) => {
		if (!isControlled) setUncontrolled(next);
		onOpenChange?.(next);
		if (turnKey !== undefined) onToggleExpanded?.(turnKey, next);
	};
	return [open, handleOpenChange] as const;
}

function WorklogThinkingRow({ step, isLive, defaultExpanded = false }: { step: WorklogStep; isLive: boolean; defaultExpanded?: boolean }) {
	const [open, setOpen] = useState(defaultExpanded);
	const duration = step.thinkingDurationMs ?? step.durationMs;
	const hasDetail = Boolean(step.thinkingText);
	const rowContent = (
		<>
			<span className="shrink-0 italic font-medium">{step.status === "running" && isLive ? "Thinking" : "Thought"}</span>
			{step.summary && <span className="min-w-0 flex-1 truncate text-[11px] text-subtle">{step.summary}</span>}
			{(hasDetail || duration !== undefined || step.thinkingTokens !== undefined) && (
				<span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] text-subtle tnum">
					{duration !== undefined && <span data-step-duration="">{formatSpan(duration)}</span>}
					{step.thinkingTokens !== undefined && <span data-step-tokens="">{formatCount(step.thinkingTokens)} tok</span>}
					{hasDetail && <ChevronGlyph open={open} size={9} />}
				</span>
			)}
		</>
	);

	if (!hasDetail) {
		return (
			<div className="flex min-h-[24px] items-center gap-2 rounded-[4px] px-1.5 text-[12px] text-muted" data-worklog-step={step.id} data-step-kind="thinking" data-step-status={step.status}>
				{rowContent}
			</div>
		);
	}

	return (
		<Collapsible open={open} onOpenChange={setOpen} data-worklog-step={step.id} data-step-kind="thinking" data-step-status={step.status}>
			<CollapsibleTrigger type="button" data-worklog-step-trigger={step.id} className={cx(STEP_TRIGGER_CLASS, "text-muted hover:text-ink")}>
				{rowContent}
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-worklog-step-detail={step.id}>
				<div className="mt-1 mb-1.5 ml-1.5 border-l border-line pl-3">
					<ThinkingScrollBody text={step.thinkingText ?? ""} open={open} isLive={isLive && step.status === "running"} />
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
}

function WorklogToolRow({ step, isLive }: { step: WorklogStep; isLive: boolean }) {
	const [open, setOpen] = useState(false);
	const { call, result } = useMemo(() => stepToToolRenderProps(step), [step]);
	const renderer = useMemo(() => findToolRenderer(call.name), [call.name]);
	const parsedName = useMemo(() => parseToolName(call.name), [call.name]);
	const Component = renderer.Component;
	const label = renderer.label ? renderer.label(parsedName) : step.toolName || step.verb;
	const summary = renderer.summary?.(call) ?? step.summary;
	const summaryTone = renderer.summaryTone?.(call) ?? "muted";
	const metric = renderer.metric?.(call, result);

	return (
		<Collapsible open={open} onOpenChange={setOpen} data-worklog-step={step.id} data-step-kind="tool" data-step-status={step.status} data-tool={renderer.id} data-tool-name={call.name}>
			<CollapsibleTrigger type="button" data-worklog-step-trigger={step.id} className={STEP_TRIGGER_CLASS}>
				{(step.status === "error" || (step.status === "running" && isLive)) && <StatusGlyph mark={stepPaneMark(step, isLive)} size={11} />}
				<span className={cx("shrink-0 font-medium", step.status === "error" ? "text-red" : "text-ink")}>{label}</span>
				{summary && <span className={cx("min-w-0 flex-1 truncate font-mono text-[11px]", summaryTone === "blue" ? "text-blue" : "text-muted")}>{summary}</span>}
				<span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] tnum">
					{metric}
					{step.durationMs !== undefined && <span className="text-subtle" data-step-duration="">{formatSpan(step.durationMs)}</span>}
					<ChevronGlyph open={open} size={9} />
				</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-worklog-step-detail={step.id}>
				<div className="mt-1.5 mb-2 ml-2 border-l border-line pl-3">
					<Component call={call} result={result} />
					{result?.isError && !renderer.handlesErrors && <div className="mt-2"><ToolErrorCallout result={result} /></div>}
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
}

export interface WorklogGroupViewProps {
	block: WorklogBlock;
	isLive?: boolean;
	defaultExpanded?: boolean;
	expanded?: boolean;
	onExpandedChange?: (expanded: boolean) => void;
	turnKey?: string;
	onToggleExpanded?: (turnKey: string, expanded: boolean) => void;
	defaultThinkingExpanded?: boolean;
	onFork?: (entryId: string) => void;
	onNavigateTree?: (targetId: string) => void;
	className?: string;
}

export const WorklogGroupView = memo(function WorklogGroupView({
	block, isLive = false, defaultExpanded = false, expanded: controlledExpanded, onExpandedChange,
	turnKey, onToggleExpanded, defaultThinkingExpanded = false, onFork, onNavigateTree, className,
}: WorklogGroupViewProps) {
	const [expanded, handleOpenChange] = useControllableOpen(controlledExpanded, defaultExpanded, onExpandedChange, turnKey ?? block.id, onToggleExpanded);
	const stats = useMemo(() => resolveWorklogStats(block), [block]);
	const latestRunningStep = useMemo(() => {
		if (!isLive) return undefined;
		for (let i = block.steps.length - 1; i >= 0; i -= 1) {
			if (block.steps[i]!.status === "running") return block.steps[i];
		}
		return block.steps[block.steps.length - 1];
	}, [block.steps, isLive]);
	const thinkingVerb = isLive && stats.toolCount === 0 ? "Thinking" : "Thought";

	return (
		<Collapsible
			open={expanded}
			onOpenChange={handleOpenChange}
			className={cx("space-y-1 text-ink", className)}
			data-worklog-group=""
			data-worklog-id={block.id}
			data-worklog-live={isLive ? "true" : "false"}
			data-worklog-expanded={expanded ? "true" : "false"}
		>
			<CollapsibleTrigger type="button" data-worklog-summary="" className={SUMMARY_TRIGGER_CLASS}>
				<ChevronGlyph open={expanded} size={10} />
				{isLive ? <StatusGlyph mark="working" size={11} /> : block.errorCount > 0 ? <StatusGlyph mark="error" size={11} /> : null}

				{stats.thinkingCount > 0 && (
					<span className={cx("shrink-0 font-medium tnum transition-colors", isLive ? "text-ink" : "text-muted group-hover/wl:text-ink")} data-worklog-thinking-summary="">
						{stats.thinkingDurationMs !== undefined ? `${thinkingVerb} ${formatSpan(stats.thinkingDurationMs)}` : thinkingVerb}
					</span>
				)}

				{stats.toolCount > 0 && (
					<span className={cx("shrink-0 tnum transition-colors", stats.thinkingCount === 0 ? "font-medium text-muted group-hover/wl:text-ink" : "text-subtle group-hover/wl:text-muted")} data-worklog-tools-summary="">
						{stats.toolCount} {stats.toolCount === 1 ? "tool" : "tools"}
						{stats.toolDurationMs !== undefined ? ` (${formatSpan(stats.toolDurationMs)})` : ""}
					</span>
				)}

				{(stats.diffAdded > 0 || stats.diffRemoved > 0) && (
					<span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] tnum" data-worklog-diff="">
						{stats.diffAdded > 0 && <span className="text-green">+{formatCount(stats.diffAdded)}</span>}
						{stats.diffRemoved > 0 && <span className="text-red">-{formatCount(stats.diffRemoved)}</span>}
					</span>
				)}

				{block.errorCount > 0 && (
					<span className="shrink-0 font-medium text-red tnum" data-worklog-errors="">
						{block.errorCount === 1 ? "1 error" : `${block.errorCount} errors`}
					</span>
				)}

				{isLive && !expanded && latestRunningStep && (
					<span className="min-w-0 truncate font-mono text-[11px] text-subtle">{stepLivePreview(latestRunningStep)}</span>
				)}

				<span className="shrink-0 text-[11px] text-subtle/80 opacity-0 transition-opacity duration-100 group-hover/wl:opacity-100 group-focus-visible/wl:opacity-100" data-worklog-toggle-label="">
					{expanded ? "Collapse" : "Expand"}
				</span>
			</CollapsibleTrigger>

			<CollapsiblePanel className="my-0 py-0" data-worklog-steps="">
				<div className={cx(WORKLOG_PANEL_CLASS, "space-y-1")}>
					<div className="space-y-0.5">
						{block.steps.map((step) =>
							step.kind === "thinking" ? (
								<WorklogThinkingRow key={step.id} step={step} isLive={isLive} defaultExpanded={defaultThinkingExpanded} />
							) : (
								<WorklogToolRow key={step.id} step={step} isLive={isLive} />
							),
						)}
					</div>
					{(onFork || onNavigateTree) && (
						<div className="mt-1.5 flex items-center gap-3 border-t border-line/70 px-1.5 pt-1.5 text-[11px] text-subtle">
							{onFork && <button type="button" onClick={() => onFork(block.lastEntryId)} className="hover:text-ink" data-worklog-fork={block.lastEntryId}>Fork here</button>}
							{onNavigateTree && <button type="button" onClick={() => onNavigateTree(block.lastEntryId)} className="hover:text-ink" data-worklog-navigate={block.lastEntryId}>Navigate branch</button>}
						</div>
					)}
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
});

export interface StreamingThinkingBlockProps {
	thinking: string;
	durationMs?: number;
	tokens?: number;
	defaultExpanded?: boolean;
	expanded?: boolean;
	onExpandedChange?: (expanded: boolean) => void;
	turnKey?: string;
	onToggleExpanded?: (turnKey: string, expanded: boolean) => void;
}

export const StreamingThinkingBlock = memo(function StreamingThinkingBlock({
	thinking, durationMs, tokens, defaultExpanded = false, expanded: controlledExpanded, onExpandedChange, turnKey, onToggleExpanded,
}: StreamingThinkingBlockProps) {
	const [open, handleOpenChange] = useControllableOpen(controlledExpanded, defaultExpanded, onExpandedChange, turnKey, onToggleExpanded);
	const preview = truncateLine(thinking, 76);

	return (
		<Collapsible open={open} onOpenChange={handleOpenChange} className="space-y-1" data-thinking-block="" data-thinking-expanded={open ? "true" : "false"}>
			<CollapsibleTrigger type="button" data-thinking-trigger="" className={SUMMARY_TRIGGER_CLASS}>
				<ChevronGlyph open={open} size={10} />
				<StatusGlyph mark="working" size={11} />
				<span className="shrink-0 font-medium text-ink tnum">{durationMs !== undefined ? `Thinking ${formatSpan(durationMs)}` : "Thinking"}</span>
				{!open && preview && <span className="min-w-0 truncate text-[11px] text-subtle">{preview}</span>}
				<span className="flex shrink-0 items-center gap-2 text-[11px] text-subtle tnum">
					{tokens !== undefined && <span className="font-mono">{formatCount(tokens)} tok</span>}
					<span className="opacity-0 transition-opacity duration-100 group-hover/wl:opacity-100 group-focus-visible/wl:opacity-100">{open ? "Collapse" : "Expand"}</span>
				</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-thinking-body="">
				<div className={WORKLOG_PANEL_CLASS}>
					<ThinkingScrollBody text={thinking} open={open} isLive />
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
});

export const StreamingBashBlock = memo(function StreamingBashBlock({
	id, command, stdout, stderr, defaultExpanded = false,
}: { id: string; command?: string; stdout: string; stderr: string; defaultExpanded?: boolean }) {
	const [open, setOpen] = useState(defaultExpanded);

	return (
		<Collapsible open={open} onOpenChange={setOpen} className="space-y-1" data-bash-stream={id} data-bash-expanded={open ? "true" : "false"}>
			<CollapsibleTrigger
				type="button"
				data-bash-trigger=""
				className="-mx-2 flex min-h-[28px] w-[calc(100%+16px)] items-center gap-2.5 rounded-[4px] px-2 py-1 text-left text-[12px] text-muted outline-none transition-colors duration-100 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
			>
				<ChevronGlyph open={open} size={10} />
				<StatusGlyph mark="working" size={11} />
				<span className="shrink-0 font-medium text-ink">Bash</span>
				<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">{truncateLine(command ?? "bash", 80)}</span>
				<span className="ml-auto shrink-0 text-[11px] text-subtle">{open ? "Collapse" : "Expand"}</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-bash-body="">
				<div className={cx(WORKLOG_PANEL_CLASS, "space-y-2")}>
					{command && <CodeBlock code={command} language="bash" wrap />}
					{stdout && <OutputBlock text={stdout} />}
					{stderr && <pre className="max-h-60 overflow-auto rounded-[4px] border border-red/25 bg-red-soft p-2 font-mono text-[12px] whitespace-pre-wrap text-red">{stderr}</pre>}
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
});
