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
	sanitize,
	type AgentAttachEntry,
	type AgentImage,
	type OversizedSessionEntryStub,
	type PendingAgentUIRequest,
	type SessionEntryRecord,
} from "../contract";
import { StatusGlyph, type PaneMark } from "./status";

export type WorklogStepKind = "thinking" | "tool";
export type WorklogStepStatus = "running" | "done" | "error";

export interface WorklogStep {
	id: string;
	kind: WorklogStepKind;
	/** Source session entry id (assistant message for thinking/toolCall, or toolResult for orphan results). */
	entryId: string;
	/** Matching `toolResult` entry id once completed. */
	resultEntryId?: string;
	toolCallId?: string;
	toolName?: string;
	/** Human-friendly verb (`Thought`, `Read`, `Edited`, `Ran`, `Searched`, etc.). */
	verb: string;
	/** Concise 1-line target summary (file path, shell command, query, or thinking preview). */
	summary: string;
	thinkingText?: string;
	/** Parsed structured arguments object for shared `session/tools/registry` renderers. */
	argsObject?: Record<string, unknown>;
	argsText?: string;
	resultText?: string;
	/** Original `toolResult` content blocks (preserves inline images for screenshots/reads). */
	resultContent?: Array<TextContent | ImageContent>;
	/** Structured `details` payload from `toolResult` (truncation, delivery state, subagent metrics, etc.). */
	resultDetails?: unknown;
	/** Tool execution latency in ms (explicit `durationMs` or timestamp delta). */
	durationMs?: number;
	/** Thinking duration in ms when recorded on the message or thinking block. */
	thinkingDurationMs?: number;
	/** Thinking token count when recorded on the message or thinking block. */
	thinkingTokens?: number;
	/** Computed line additions/deletions for edit steps. */
	diffStats?: { added: number; removed: number };
	/** Epoch ms when the call/step began. */
	startedAt?: number;
	/** Epoch ms when the call/step completed. */
	finishedAt?: number;
	status: WorklogStepStatus;
}

export interface WorklogBlock {
	kind: "worklog";
	/** Stable block key derived from the first folded entry id. */
	id: string;
	steps: WorklogStep[];
	/** All session entry IDs folded into this block (preserves fork/navigate navigation). */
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

export interface AssistantProseItem {
	kind: "assistant";
	id: string;
	entry: SessionEntryRecord;
	text: string;
	images: AgentImage[];
}

export interface ApprovalResolutionItem {
	kind: "approval_resolution";
	/** Entry ID of the persisted `pika.approval_resolution` custom session entry. */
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

export interface PassthroughEntryItem {
	kind: "entry";
	id: string;
	entry: AgentAttachEntry;
}

export type TranscriptGroupItem = WorklogBlock | AssistantProseItem | ApprovalResolutionItem | PassthroughEntryItem;

const APPROVAL_RESOLUTION_METHODS: ReadonlySet<PendingAgentUIRequest["method"]> = new Set([
	"select",
	"confirm",
	"input",
	"editor",
	"diff_review",
	"findings_picker",
	"herder_review",
]);

const APPROVAL_OUTCOME_TONES: ReadonlySet<ApprovalResolutionItem["outcomeTone"]> = new Set([
	"positive",
	"neutral",
	"negative",
]);

/**
 * Parses a persisted Phase 4 `pika.approval_resolution` (`v: 1`) Pi custom session entry into a
 * first-class `ApprovalResolutionItem` so resolved approvals survive reloads, hibernation, and multi-device attach.
 */
export function parseApprovalResolutionEntry(rec: SessionEntryRecord): ApprovalResolutionItem | undefined {
	if (rec.type !== "custom" || rec.customType !== "pika.approval_resolution") return undefined;
	const data = asRecord(rec.data);
	if (!data || data.v !== 1) return undefined;
	const requestId = typeof data.requestId === "string" ? sanitize(data.requestId).trim() : "";
	if (!requestId) return undefined;
	const outcome = asRecord(data.outcome);
	if (!outcome) return undefined;
	const rawTone = outcome.tone;
	if (typeof rawTone !== "string" || !APPROVAL_OUTCOME_TONES.has(rawTone as ApprovalResolutionItem["outcomeTone"])) {
		return undefined;
	}
	const decisionLabel = typeof outcome.decisionLabel === "string" ? sanitize(outcome.decisionLabel).trim() : "";
	if (!decisionLabel) return undefined;

	const rawMethod = data.method;
	const method: PendingAgentUIRequest["method"] =
		typeof rawMethod === "string" && APPROVAL_RESOLUTION_METHODS.has(rawMethod as PendingAgentUIRequest["method"])
			? (rawMethod as PendingAgentUIRequest["method"])
			: "confirm";
	const title = (typeof data.title === "string" ? sanitize(data.title).trim() : "") || "Approval request";
	const path = typeof data.path === "string" && sanitize(data.path).trim() ? sanitize(data.path).trim() : undefined;
	const tool = data.tool === "edit" || data.tool === "write" ? data.tool : undefined;
	const summary =
		(typeof outcome.summary === "string" && sanitize(outcome.summary).trim() ? sanitize(outcome.summary).trim() : undefined) ??
		path;
	const note = typeof outcome.note === "string" && sanitize(outcome.note).trim() ? sanitize(outcome.note).trim() : undefined;
	const resolvedAt =
		typeof data.resolvedAt === "number" && Number.isFinite(data.resolvedAt) && data.resolvedAt >= 0 ? data.resolvedAt : 0;

	return {
		kind: "approval_resolution",
		id: rec.id,
		entryId: rec.id,
		entry: rec,
		requestId,
		method,
		title,
		outcomeTone: rawTone as ApprovalResolutionItem["outcomeTone"],
		decisionLabel,
		...(summary ? { summary } : {}),
		...(note ? { note } : {}),
		...(path ? { path } : {}),
		...(tool ? { tool } : {}),
		resolvedAt,
	};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isOversizedStub(entry: AgentAttachEntry): entry is OversizedSessionEntryStub {
	return "oversized" in entry && entry.oversized === true;
}

function parseEpochMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function truncateLine(text: string, max = 88): string {
	const firstLine =
		text
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find(Boolean) ?? "";
	const collapsed = firstLine.replace(/\s+/g, " ").trim();
	if (collapsed.length <= max) return collapsed;
	return `${collapsed.slice(0, max - 1)}…`;
}

function firstStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return sanitize(value.trim());
	}
	return undefined;
}

function formatArgsText(args: unknown): string | undefined {
	if (args === undefined || args === null) return undefined;
	if (typeof args === "string") {
		const trimmed = args.trim();
		return trimmed || undefined;
	}
	try {
		const serialized = JSON.stringify(args, null, 2);
		return serialized && serialized !== "{}" ? serialized : undefined;
	} catch {
		return undefined;
	}
}

function parseArgsObject(args: unknown): Record<string, unknown> | undefined {
	if (typeof args === "string") {
		try {
			return asRecord(JSON.parse(args));
		} catch {
			return undefined;
		}
	}
	return asRecord(args);
}

/** Extracts a concise verb + 1-line target summary from a tool call name and arguments. */
export function summarizeToolCall(rawName: string, rawArgs: unknown): { verb: string; summary: string } {
	const name = sanitize(rawName).trim() || "tool";
	const lower = name.toLowerCase();
	const args = parseArgsObject(rawArgs);

	const path = args ? firstStringField(args, ["path", "file_path", "filePath", "file", "target", "dir", "directory"]) : undefined;
	const command = args ? firstStringField(args, ["command", "cmd", "script"]) : undefined;
	const pattern = args ? firstStringField(args, ["pattern", "query", "regex", "search", "text"]) : undefined;
	const url = args ? firstStringField(args, ["url", "href"]) : undefined;

	if (lower === "read" || lower === "read_file" || lower === "view_file" || lower === "cat") {
		let target = path ?? "";
		if (args && target) {
			const start = typeof args.offset === "number" ? args.offset : typeof args.startLine === "number" ? args.startLine : undefined;
			const end =
				typeof args.endLine === "number"
					? args.endLine
					: start !== undefined && typeof args.limit === "number"
						? start + args.limit - 1
						: undefined;
			if (start !== undefined && end !== undefined) target = `${target}:${start}-${end}`;
			else if (start !== undefined) target = `${target}:${start}`;
		}
		return { verb: "Read", summary: truncateLine(target) };
	}

	if (lower === "edit" || lower === "edit_file" || lower === "multi_edit" || lower === "replace_file_content" || lower === "patch") {
		return { verb: "Edited", summary: truncateLine(path ?? "") };
	}

	if (lower === "write" || lower === "write_file" || lower === "create_file") {
		return { verb: "Wrote", summary: truncateLine(path ?? "") };
	}

	if (lower === "bash" || lower === "shell" || lower === "run_command" || lower === "exec" || lower === "terminal") {
		const cmdText = command ?? (typeof rawArgs === "string" ? sanitize(rawArgs) : "");
		return { verb: "Ran", summary: truncateLine(cmdText) };
	}

	if (
		lower === "grep" ||
		lower === "rg" ||
		lower === "ripgrep" ||
		lower === "search" ||
		lower === "grep_search" ||
		lower === "find_in_files" ||
		lower === "ffgrep" ||
		lower === "multi_grep" ||
		lower === "fff-multi-grep"
	) {
		const patterns = args && Array.isArray(args.patterns) ? args.patterns.filter((p): p is string => typeof p === "string") : [];
		const effectivePattern = pattern ?? (patterns.length > 0 ? patterns.join(" | ") : undefined);
		const scope = path ?? (args ? firstStringField(args, ["constraints"]) : undefined);
		const desc = effectivePattern ? (scope ? `${effectivePattern} in ${scope}` : effectivePattern) : (scope ?? "");
		return { verb: "Searched", summary: truncateLine(desc) };
	}

	if (lower === "find" || lower === "fffind" || lower === "find_files" || lower === "glob" || lower === "ls" || lower === "list_dir" || lower === "find_by_name") {
		return { verb: "Found", summary: truncateLine(pattern ?? path ?? "") };
	}

	if (lower === "web_search" || lower === "search_web") {
		return { verb: "Searched web", summary: truncateLine(pattern ?? url ?? "") };
	}

	if (lower === "fetch" || lower === "web_fetch" || lower === "read_url") {
		return { verb: "Fetched", summary: truncateLine(url ?? "") };
	}

	if (lower === "agent_browser" || lower === "browser" || lower === "agent_desktop") {
		const argv = args && Array.isArray(args.argv) ? args.argv.filter((a): a is string => typeof a === "string").join(" ") : undefined;
		const action = argv || (args ? firstStringField(args, ["action", "command", "url", "selector"]) : undefined);
		return { verb: lower === "agent_desktop" ? "Desktop" : "Browser", summary: truncateLine(action ?? "") };
	}

	if (lower === "subagent" || lower === "invoke_subagent" || lower === "delegate") {
		const task = args ? firstStringField(args, ["task", "prompt", "name", "agent", "role"]) : undefined;
		return { verb: "Delegated", summary: truncateLine(task ?? "") };
	}

	// Delegate to the shared tool renderer registry when an extension renderer defines a summary.
	const renderer = findToolRenderer(name);
	if (renderer.id !== "generic" && args) {
		const toolSummary = renderer.summary?.({ type: "toolCall", id: "summary", name, arguments: args });
		if (toolSummary) {
			const label = renderer.label ? renderer.label(parseToolName(name)) : name;
			return { verb: label, summary: truncateLine(toolSummary) };
		}
	}

	const fallback =
		path ??
		command ??
		pattern ??
		url ??
		(args ? firstStringField(args, ["name", "id", "title", "message", "label", "room", "topic"]) : undefined) ??
		(typeof rawArgs === "string" ? sanitize(rawArgs) : "");
	return { verb: name, summary: truncateLine(fallback) };
}

interface ExtractedThinkingBlock {
	thinking: string;
	durationMs?: number;
	tokens?: number;
}

interface ExtractedAssistantContent {
	text: string;
	thinkingBlocks: ExtractedThinkingBlock[];
	images: AgentImage[];
	toolCalls: Array<{ id: string; name: string; args?: unknown }>;
}

function extractMessageContent(content: unknown): ExtractedAssistantContent {
	if (typeof content === "string") {
		return { text: content, thinkingBlocks: [], images: [], toolCalls: [] };
	}
	if (!Array.isArray(content)) {
		return { text: "", thinkingBlocks: [], images: [], toolCalls: [] };
	}
	const textParts: string[] = [];
	const thinkingBlocks: ExtractedThinkingBlock[] = [];
	const images: AgentImage[] = [];
	const toolCalls: Array<{ id: string; name: string; args?: unknown }> = [];

	for (const block of content) {
		const item = asRecord(block);
		if (!item) continue;
		if (item.type === "text" && typeof item.text === "string") {
			textParts.push(item.text);
		} else if (item.type === "thinking" && typeof item.thinking === "string") {
			const trimmed = item.thinking.trim();
			if (trimmed) {
				const durationMs = finiteNonNegative(item.durationMs);
				const tokens = finiteNonNegative(item.tokens) ?? finiteNonNegative(item.thinkingTokens);
				thinkingBlocks.push({
					thinking: trimmed,
					...(durationMs !== undefined ? { durationMs } : {}),
					...(tokens !== undefined ? { tokens } : {}),
				});
			}
		} else if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
			images.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else if (item.type === "toolCall" && typeof item.name === "string") {
			toolCalls.push({
				id: typeof item.id === "string" && item.id ? item.id : `tc-${toolCalls.length}`,
				name: sanitize(item.name),
				args: item.arguments ?? item.args,
			});
		}
	}
	return { text: textParts.join(""), thinkingBlocks, images, toolCalls };
}

function extractToolResultContent(content: unknown): {
	text: string;
	blocks: Array<TextContent | ImageContent>;
} {
	if (typeof content === "string") {
		return { text: content, blocks: content ? [{ type: "text", text: content }] : [] };
	}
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
			blocks.push({
				type: "image",
				data: item.data,
				mimeType: item.mimeType,
				...(typeof item.src === "string" ? { src: item.src } : {}),
			});
		}
	}
	return { text: parts.join("\n"), blocks };
}

/** Adapts a `WorklogStep` into the shared `session/tools/registry` `ToolCall` + `ToolResultMessage` shapes. */
export function stepToToolRenderProps(step: WorklogStep): { call: ToolCall; result?: ToolResultMessage } {
	const name = step.toolName || step.verb || "tool";
	const parsedArgs = step.argsObject ?? parseArgsObject(step.argsText) ?? {};
	const call: ToolCall = {
		type: "toolCall",
		id: step.toolCallId || step.id,
		name,
		arguments: parsedArgs,
	};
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

	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: call.id,
		toolName: name,
		content,
		...(step.resultDetails !== undefined ? { details: step.resultDetails } : {}),
		isError: step.status === "error",
		timestamp: step.finishedAt ?? 0,
	};
	return { call, result };
}

function computeStepDiffStats(name: string, argsObject: Record<string, unknown> | undefined): { added: number; removed: number } | undefined {
	if (!argsObject) return undefined;
	const lower = name.toLowerCase();
	if (lower !== "edit" && lower !== "edit_file" && lower !== "multi_edit" && lower !== "multiedit") return undefined;
	return editDiffCounts({ type: "toolCall", id: "diff", name, arguments: argsObject });
}

function summarizeWorklogSteps(steps: readonly WorklogStep[]): {
	thinkingCount: number;
	toolCount: number;
	thinkingDurationMs: number | undefined;
	toolDurationMs: number | undefined;
	diffAdded: number;
	diffRemoved: number;
} {
	let thinkingCount = 0;
	let toolCount = 0;
	let thinkingDurationTotal = 0;
	let hasThinkingDuration = false;
	let toolDurationTotal = 0;
	let hasToolDuration = false;
	let diffAdded = 0;
	let diffRemoved = 0;

	for (const step of steps) {
		if (step.kind === "thinking") {
			thinkingCount += 1;
			const dur = step.thinkingDurationMs ?? step.durationMs;
			if (dur !== undefined && Number.isFinite(dur) && dur >= 0) {
				thinkingDurationTotal += dur;
				hasThinkingDuration = true;
			}
		} else {
			toolCount += 1;
			if (step.durationMs !== undefined && Number.isFinite(step.durationMs) && step.durationMs >= 0) {
				toolDurationTotal += step.durationMs;
				hasToolDuration = true;
			}
			const diff =
				step.diffStats ??
				(step.toolName ? computeStepDiffStats(step.toolName, step.argsObject ?? parseArgsObject(step.argsText)) : undefined);
			if (diff) {
				diffAdded += diff.added;
				diffRemoved += diff.removed;
			}
		}
	}

	return {
		thinkingCount,
		toolCount,
		thinkingDurationMs: hasThinkingDuration ? thinkingDurationTotal : undefined,
		toolDurationMs: hasToolDuration ? toolDurationTotal : undefined,
		diffAdded,
		diffRemoved,
	};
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
		kind: "worklog",
		id: `worklog:${firstEntryId}`,
		steps: draft.steps,
		entryIds: draft.entryIds,
		firstEntryId,
		lastEntryId,
		errorCount,
		hasPending,
		thinkingCount: stats.thinkingCount,
		toolCount: stats.toolCount,
		...(stats.thinkingDurationMs !== undefined ? { thinkingDurationMs: stats.thinkingDurationMs } : {}),
		...(stats.toolDurationMs !== undefined ? { toolDurationMs: stats.toolDurationMs } : {}),
		diffAdded: stats.diffAdded,
		diffRemoved: stats.diffRemoved,
	};
}

/**
 * Pure transcript grouping pass: collapses consecutive thinking blocks, assistant tool calls, and matching tool
 * results within a turn into structured `WorklogBlock` items while preserving user prompts, assistant prose
 * answers, oversized entry stubs, compaction dividers, and every underlying entry ID for fork/navigate actions.
 */
export function groupTranscriptEntries(entries: readonly AgentAttachEntry[]): TranscriptGroupItem[] {
	const items: TranscriptGroupItem[] = [];
	let openWorklog: { steps: WorklogStep[]; entryIds: string[] } | null = null;
	const deferredAfterWorklog: ApprovalResolutionItem[] = [];

	const ensureWorklog = (): { steps: WorklogStep[]; entryIds: string[] } => {
		if (!openWorklog) openWorklog = { steps: [], entryIds: [] };
		return openWorklog;
	};

	const recordEntryId = (wl: { entryIds: string[] }, id: string) => {
		if (wl.entryIds[wl.entryIds.length - 1] !== id) wl.entryIds.push(id);
	};

	const hasOpenWorklog = (): boolean => openWorklog !== null && openWorklog.steps.length > 0;

	const flushWorklog = () => {
		if (openWorklog && openWorklog.steps.length > 0) {
			items.push(finalizeWorklog(openWorklog));
		}
		openWorklog = null;
		if (deferredAfterWorklog.length > 0) {
			items.push(...deferredAfterWorklog.splice(0));
		}
	};

	for (const entry of entries) {
		if (isOversizedStub(entry)) {
			flushWorklog();
			items.push({ kind: "entry", id: entry.id, entry });
			continue;
		}

		const rec = entry as SessionEntryRecord;
		if (rec.type === "compaction") {
			flushWorklog();
			items.push({ kind: "entry", id: rec.id, entry: rec });
			continue;
		}

		// First-class Phase 4 persisted `pika.approval_resolution` entry: emit directly outside a worklog,
		// or defer until the enclosing worklog flushes so mid-worklog `toolCall <-> toolResult` pairing stays intact.
		const approvalResolution = parseApprovalResolutionEntry(rec);
		if (approvalResolution) {
			if (hasOpenWorklog()) {
				deferredAfterWorklog.push(approvalResolution);
			} else {
				items.push(approvalResolution);
			}
			continue;
		}

		const msg = asRecord(rec.message);
		const role = typeof msg?.role === "string" ? msg.role : rec.type;

		if (role === "user") {
			flushWorklog();
			items.push({ kind: "entry", id: rec.id, entry: rec });
			continue;
		}

		if (role === "assistant") {
			const { text, thinkingBlocks, images, toolCalls } = extractMessageContent(msg?.content);
			const hasProse = text.trim().length > 0 || images.length > 0;
			const callTime = parseEpochMs(msg?.timestamp) ?? parseEpochMs(rec.timestamp);
			const usage = asRecord(msg?.usage);
			const msgThinkingDuration = finiteNonNegative(msg?.thinkingDurationMs) ?? finiteNonNegative(msg?.thinkingMs);
			const msgThinkingTokens =
				finiteNonNegative(usage?.thinking) ??
				finiteNonNegative(usage?.thinkingTokens) ??
				finiteNonNegative(usage?.reasoningTokens) ??
				finiteNonNegative(msg?.thinkingTokens);

			// Fold thinking blocks into the active turn's worklog before any final prose answer.
			if (thinkingBlocks.length > 0) {
				const wl = ensureWorklog();
				recordEntryId(wl, rec.id);
				thinkingBlocks.forEach((tb, idx) => {
					const thinkingDurationMs = tb.durationMs ?? (idx === 0 ? msgThinkingDuration : undefined);
					const thinkingTokens = tb.tokens ?? (idx === 0 ? msgThinkingTokens : undefined);
					wl.steps.push({
						id: `${rec.id}:thinking:${idx}`,
						kind: "thinking",
						entryId: rec.id,
						verb: "Thought",
						summary: truncateLine(tb.thinking) || "Reasoning",
						thinkingText: tb.thinking,
						...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
						...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
						status: "done",
					});
				});
			}

			if (hasProse && toolCalls.length === 0) {
				// Final prose answer for this turn: close worklog first, then emit clean prose block preserving entry ID.
				flushWorklog();
				items.push({ kind: "assistant", id: rec.id, entry: rec, text, images });
				continue;
			}

			if (hasProse && toolCalls.length > 0) {
				// Model emitted visible prose alongside tool calls: flush prior work, emit prose, then collect new tool calls.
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
						id: `${rec.id}:tool:${tc.id || idx}`,
						kind: "tool",
						entryId: rec.id,
						toolCallId: tc.id,
						toolName: tc.name,
						verb,
						summary,
						...(argsObject ? { argsObject } : {}),
						...(argsText ? { argsText } : {}),
						...(diffStats ? { diffStats } : {}),
						...(callTime !== undefined ? { startedAt: callTime } : {}),
						status: "running",
					});
				});
			}
			continue;
		}

		if (role === "toolResult") {
			const toolCallId =
				typeof msg?.toolCallId === "string" ? msg.toolCallId : typeof msg?.tool_call_id === "string" ? msg.tool_call_id : undefined;
			const toolName = sanitize(typeof msg?.toolName === "string" ? msg.toolName : typeof msg?.name === "string" ? msg.name : "tool");
			const isError = msg?.isError === true;
			const { text: resultText, blocks: resultContent } = extractToolResultContent(msg?.content);
			const resultDetails = msg?.details;
			const resultTime = parseEpochMs(msg?.timestamp) ?? parseEpochMs(rec.timestamp);
			const explicitDuration =
				finiteNonNegative(msg?.durationMs) ??
				finiteNonNegative((rec as Record<string, unknown>).durationMs) ??
				finiteNonNegative(asRecord(resultDetails)?.durationMs);

			const wl = ensureWorklog();
			recordEntryId(wl, rec.id);

			let matched: WorklogStep | undefined;
			if (toolCallId) {
				matched = wl.steps.find((step) => step.kind === "tool" && step.toolCallId === toolCallId && step.resultEntryId === undefined);
			}
			if (!matched) {
				matched = wl.steps.find(
					(step) => step.kind === "tool" && step.resultEntryId === undefined && step.toolName?.toLowerCase() === toolName.toLowerCase(),
				);
			}

			if (matched) {
				matched.resultEntryId = rec.id;
				matched.status = isError ? "error" : "done";
				if (resultText) matched.resultText = resultText;
				if (resultContent.length > 0) matched.resultContent = resultContent;
				if (resultDetails !== undefined) matched.resultDetails = resultDetails;
				if (resultTime !== undefined) matched.finishedAt = resultTime;
				const computedDuration =
					explicitDuration ??
					(matched.startedAt !== undefined && resultTime !== undefined && resultTime >= matched.startedAt
						? resultTime - matched.startedAt
						: undefined);
				if (computedDuration !== undefined) matched.durationMs = computedDuration;
			} else {
				const { verb } = summarizeToolCall(toolName, undefined);
				wl.steps.push({
					id: `${rec.id}:result`,
					kind: "tool",
					entryId: rec.id,
					resultEntryId: rec.id,
					...(toolCallId ? { toolCallId } : {}),
					toolName,
					verb,
					summary: isError ? truncateLine(resultText) || "Error" : "",
					...(resultText ? { resultText } : {}),
					...(resultContent.length > 0 ? { resultContent } : {}),
					...(resultDetails !== undefined ? { resultDetails } : {}),
					...(explicitDuration !== undefined ? { durationMs: explicitDuration } : {}),
					...(resultTime !== undefined ? { finishedAt: resultTime } : {}),
					status: isError ? "error" : "done",
				});
			}
			continue;
		}

		// Non-visual session metadata entries (e.g. model_change, thinking_level_change) pass through when no worklog
		// is open, without splitting a toolCall from its toolResult mid-turn.
		if (!openWorklog) {
			items.push({ kind: "entry", id: rec.id, entry: rec });
		}
	}

	flushWorklog();
	return items;
}

/**
 * Returns true when at least one grouped transcript item renders visible UI (`worklog`, `assistant`,
 * `approval_resolution`, `user` message, `compaction` divider, or oversized stub), excluding invisible
 * session metadata entries such as `model_change`, `thinking_level_change`, `system`, and unknown `custom`.
 */
export function hasVisibleTranscriptItems(items: readonly TranscriptGroupItem[]): boolean {
	for (const item of items) {
		if (item.kind === "worklog" || item.kind === "assistant" || item.kind === "approval_resolution") return true;
		if (isOversizedStub(item.entry)) return true;
		const rec = item.entry as SessionEntryRecord;
		if (rec.type === "compaction") return true;
		const msg = asRecord(rec.message);
		if (msg?.role === "user") return true;
	}
	return false;
}

/**
 * Collects all disclosure identity keys for a `WorklogBlock` (`block.id` plus every mapped live
 * `handoffKey` for its folded entries) so expanding a live worklog stays open even if a later merged
 * entry introduces a `handoffKey`, and collapsing clears every alias atomically.
 */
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

/**
 * Resolves a stable turn key for a settled `WorklogBlock` using `handoffKeys` so a user who expanded
 * `StreamingThinkingBlock` during live streaming keeps the settled `WorklogGroupView` expanded seamlessly.
 */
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
		<svg
			width={size}
			height={size}
			viewBox="0 0 10 10"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.4}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className={cx("shrink-0 text-subtle transition-transform duration-(--dur-micro) ease-(--ease-standard) motion-reduce:transition-none", open && "rotate-90")}
		>
			<path d="M3.75 2.25 6.5 5 3.75 7.75" />
		</svg>
	);
}

function stepPaneMark(step: WorklogStep, isLive: boolean): PaneMark {
	if (step.status === "error") return "error";
	if (step.status === "running") return isLive ? "working" : "exited";
	return "done";
}

function stepLivePreview(step: WorklogStep): string {
	if (step.kind === "thinking") return step.summary;
	const { call } = stepToToolRenderProps(step);
	const renderer = findToolRenderer(call.name);
	const label = renderer.label ? renderer.label(parseToolName(call.name)) : step.toolName || step.verb;
	const summary = renderer.summary?.(call) ?? step.summary;
	return summary ? `${label} ${summary}` : label;
}

const THINKING_FOLLOW_THRESHOLD_PX = 24;

/**
 * Scrollable Markdown thinking body (`max-h-72 overflow-auto`) shared by `StreamingThinkingBlock`
 * and `WorklogThinkingRow` across Agent and Conversations views:
 * - Renders GFM Markdown (bold, lists, inline code, fenced code blocks, tables) via block-memoized `StreamingMarkdown`.
 * - Automatically stays scrolled to the latest tokens while live (observing both outer & inner content height),
 *   pausing immediately if the user scrolls upward and resuming when scrolled back within 24px of bottom.
 */
function ThinkingScrollBody({ text, open, isLive }: { text: string; open: boolean; isLive: boolean }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const pinnedRef = useRef(true);
	const prevOpenRef = useRef(false);

	const handleScroll = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
		pinnedRef.current = remaining <= THINKING_FOLLOW_THRESHOLD_PX;
	}, []);

	useLayoutEffect(() => {
		const wasOpen = prevOpenRef.current;
		prevOpenRef.current = open;
		if (!open || !isLive) return;
		if (!wasOpen) {
			pinnedRef.current = true;
		}
		if (!pinnedRef.current) return;
		const el = scrollRef.current;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
		if (!wasOpen && typeof requestAnimationFrame === "function") {
			const rafId = requestAnimationFrame(() => {
				const node = scrollRef.current;
				if (node && pinnedRef.current) {
					node.scrollTop = node.scrollHeight;
				}
			});
			return () => cancelAnimationFrame(rafId);
		}
	}, [open, isLive, text]);

	useEffect(() => {
		if (!open || !isLive || typeof ResizeObserver === "undefined") return;
		const scrollEl = scrollRef.current;
		const contentEl = contentRef.current;
		if (!scrollEl) return;
		const ro = new ResizeObserver(() => {
			if (pinnedRef.current && scrollRef.current) {
				scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
			}
		});
		ro.observe(scrollEl);
		if (contentEl) ro.observe(contentEl);
		return () => ro.disconnect();
	}, [open, isLive]);

	return (
		<div
			ref={scrollRef}
			onScroll={handleScroll}
			data-thinking-scroll=""
			className="max-h-72 overflow-auto pr-1 select-text"
		>
			<div ref={contentRef}>
				<StreamingMarkdown text={text} streaming={isLive} showCursor={false} className="prose-thinking" />
			</div>
		</div>
	);
}

function WorklogThinkingRow({
	step,
	isLive,
	defaultExpanded = false,
}: {
	step: WorklogStep;
	isLive: boolean;
	defaultExpanded?: boolean;
}) {
	const [open, setOpen] = useState(defaultExpanded);
	const duration = step.thinkingDurationMs ?? step.durationMs;
	const hasDetail = Boolean(step.thinkingText);
	const label = step.status === "running" && isLive ? "Thinking" : "Thought";

	if (!hasDetail) {
		return (
			<div
				className="flex min-h-[24px] items-center gap-2 rounded-[4px] px-1.5 text-[12px] text-muted"
				data-worklog-step={step.id}
				data-step-kind="thinking"
				data-step-status={step.status}
			>
				<span className="shrink-0 italic font-medium">{label}</span>
				{step.summary && <span className="min-w-0 flex-1 truncate text-[11px] text-subtle">{step.summary}</span>}
				{(duration !== undefined || step.thinkingTokens !== undefined) && (
					<span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] text-subtle tnum">
						{duration !== undefined && <span data-step-duration="">{formatSpan(duration)}</span>}
						{step.thinkingTokens !== undefined && <span data-step-tokens="">{formatCount(step.thinkingTokens)} tok</span>}
					</span>
				)}
			</div>
		);
	}

	return (
		<Collapsible open={open} onOpenChange={setOpen} data-worklog-step={step.id} data-step-kind="thinking" data-step-status={step.status}>
			<CollapsibleTrigger
				type="button"
				data-worklog-step-trigger={step.id}
				className="flex min-h-[24px] w-full items-center gap-2 rounded-[4px] px-1.5 text-left text-[12px] text-muted outline-none transition-colors duration-100 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
			>
				<span className="shrink-0 italic font-medium">{label}</span>
				{step.summary && <span className="min-w-0 flex-1 truncate text-[11px] text-subtle">{step.summary}</span>}
				<span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] text-subtle tnum">
					{duration !== undefined && <span data-step-duration="">{formatSpan(duration)}</span>}
					{step.thinkingTokens !== undefined && <span data-step-tokens="">{formatCount(step.thinkingTokens)} tok</span>}
					<ChevronGlyph open={open} size={9} />
				</span>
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
	const mark = stepPaneMark(step, isLive);
	const showGlyph = step.status === "error" || (step.status === "running" && isLive);

	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			data-worklog-step={step.id}
			data-step-kind="tool"
			data-step-status={step.status}
			data-tool={renderer.id}
			data-tool-name={call.name}
		>
			<CollapsibleTrigger
				type="button"
				data-worklog-step-trigger={step.id}
				className="flex min-h-[24px] w-full items-center gap-2 rounded-[4px] px-1.5 text-left text-[12px] outline-none transition-colors duration-100 hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
			>
				{showGlyph && <StatusGlyph mark={mark} size={11} />}
				<span className={cx("shrink-0 font-medium", step.status === "error" ? "text-red" : "text-ink")}>{label}</span>
				{summary && (
					<span className={cx("min-w-0 flex-1 truncate font-mono text-[11px]", summaryTone === "blue" ? "text-blue" : "text-muted")}>
						{summary}
					</span>
				)}
				<span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] tnum">
					{metric}
					{step.durationMs !== undefined && (
						<span className="text-subtle" data-step-duration="">
							{formatSpan(step.durationMs)}
						</span>
					)}
					<ChevronGlyph open={open} size={9} />
				</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-worklog-step-detail={step.id}>
				<div className="mt-1.5 mb-2 ml-2 border-l border-line pl-3">
					<Component call={call} result={result} />
					{result?.isError && !renderer.handlesErrors && (
						<div className="mt-2">
							<ToolErrorCallout result={result} />
						</div>
					)}
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
}

function WorklogStepRow({
	step,
	isLive,
	defaultThinkingExpanded = false,
}: {
	step: WorklogStep;
	isLive: boolean;
	defaultThinkingExpanded?: boolean;
}) {
	if (step.kind === "thinking") return <WorklogThinkingRow step={step} isLive={isLive} defaultExpanded={defaultThinkingExpanded} />;
	return <WorklogToolRow step={step} isLive={isLive} />;
}

export interface WorklogGroupViewProps {
	block: WorklogBlock;
	/** True while the worklog belongs to the active streaming/running turn. */
	isLive?: boolean;
	defaultExpanded?: boolean;
	/** Optional controlled expanded state for carrying disclosure continuity from `StreamingThinkingBlock`. */
	expanded?: boolean;
	/** Called when expanded state changes in controlled or uncontrolled mode. */
	onExpandedChange?: (expanded: boolean) => void;
	/** Stable turn key passed back to `onToggleExpanded` to avoid per-item inline closures. */
	turnKey?: string;
	/** Stable keyed toggle handler `(turnKey, expanded) => void` for memoized transcript rows. */
	onToggleExpanded?: (turnKey: string, expanded: boolean) => void;
	/** Opens nested thinking rows automatically when carrying an expanded live thinking block into settled state. */
	defaultThinkingExpanded?: boolean;
	onFork?: (entryId: string) => void;
	onNavigateTree?: (targetId: string) => void;
	className?: string;
}

/**
 * Calm default-folded turn workstream (`docs/specs/DESIGN_SYSTEM.md` — Graphite Flat Compact):
 * - Folded by default both while streaming (`isLive === true`) and once settled (`isLive === false`).
 * - Single flat 1-line summary button (`Thought 3.4s  5 tools (4.1s)  +28 -9  Expand`, zero `·` middle-dots,
 *   zero boxy cards) that expands/collapses in 1 click at any time.
 * - Expanded rows render thinking blocks cleanly and delegate every tool call to the unified
 *   `apps/web/src/session/tools/registry.tsx` renderer with right-aligned tabular execution latency.
 */
export const WorklogGroupView = memo(function WorklogGroupView({
	block,
	isLive = false,
	defaultExpanded = false,
	expanded: controlledExpanded,
	onExpandedChange,
	turnKey,
	onToggleExpanded,
	defaultThinkingExpanded = false,
	onFork,
	onNavigateTree,
	className,
}: WorklogGroupViewProps) {
	const [uncontrolledExpanded, setUncontrolledExpanded] = useState<boolean>(() => defaultExpanded);
	const isControlled = controlledExpanded !== undefined;
	const expanded = isControlled ? controlledExpanded : uncontrolledExpanded;
	const resolvedTurnKey = turnKey ?? block.id;

	const handleOpenChange = (next: boolean) => {
		if (!isControlled) setUncontrolledExpanded(next);
		onExpandedChange?.(next);
		onToggleExpanded?.(resolvedTurnKey, next);
	};

	const stats = useMemo(() => {
		if (
			block.thinkingCount !== undefined &&
			block.toolCount !== undefined &&
			block.diffAdded !== undefined &&
			block.diffRemoved !== undefined
		) {
			return {
				thinkingCount: block.thinkingCount,
				toolCount: block.toolCount,
				thinkingDurationMs: block.thinkingDurationMs,
				toolDurationMs: block.toolDurationMs,
				diffAdded: block.diffAdded,
				diffRemoved: block.diffRemoved,
			};
		}
		return summarizeWorklogSteps(block.steps);
	}, [block]);

	const errorWord = block.errorCount === 1 ? "1 error" : `${block.errorCount} errors`;
	const latestRunningStep = useMemo(() => {
		if (!isLive) return undefined;
		for (let i = block.steps.length - 1; i >= 0; i -= 1) {
			if (block.steps[i]!.status === "running") return block.steps[i];
		}
		return block.steps[block.steps.length - 1];
	}, [block.steps, isLive]);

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
			<CollapsibleTrigger
				type="button"
				data-worklog-summary=""
				className="group/wl -ml-1.5 inline-flex max-w-full min-h-[24px] items-center gap-2 rounded-[5px] px-1.5 py-0.5 text-left text-[12px] text-subtle outline-none transition-colors duration-100 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
			>
				<ChevronGlyph open={expanded} size={10} />
				{isLive ? (
					<StatusGlyph mark="working" size={11} />
				) : block.errorCount > 0 ? (
					<StatusGlyph mark="error" size={11} />
				) : null}

				{stats.thinkingCount > 0 && (
					<span
						className={cx("shrink-0 font-medium tnum transition-colors", isLive ? "text-ink" : "text-muted group-hover/wl:text-ink")}
						data-worklog-thinking-summary=""
					>
						{isLive && stats.toolCount === 0
							? stats.thinkingDurationMs !== undefined
								? `Thinking ${formatSpan(stats.thinkingDurationMs)}`
								: "Thinking"
							: stats.thinkingDurationMs !== undefined
								? `Thought ${formatSpan(stats.thinkingDurationMs)}`
								: "Thought"}
					</span>
				)}

				{stats.toolCount > 0 && (
					<span
						className={cx(
							"shrink-0 tnum transition-colors",
							stats.thinkingCount === 0 ? "font-medium text-muted group-hover/wl:text-ink" : "text-subtle group-hover/wl:text-muted",
						)}
						data-worklog-tools-summary=""
					>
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
						{errorWord}
					</span>
				)}

				{isLive && !expanded && latestRunningStep && (
					<span className="min-w-0 truncate font-mono text-[11px] text-subtle">{stepLivePreview(latestRunningStep)}</span>
				)}

				<span
					className="shrink-0 text-[11px] text-subtle/80 opacity-0 transition-opacity duration-100 group-hover/wl:opacity-100 group-focus-visible/wl:opacity-100"
					data-worklog-toggle-label=""
				>
					{expanded ? "Collapse" : "Expand"}
				</span>
			</CollapsibleTrigger>

			<CollapsiblePanel className="my-0 py-0" data-worklog-steps="">
				<div className="ml-[5px] space-y-1 border-l border-line py-1 pl-3.5">
					<div className="space-y-0.5">
						{block.steps.map((step) => (
							<WorklogStepRow
								key={step.id}
								step={step}
								isLive={isLive}
								defaultThinkingExpanded={defaultThinkingExpanded}
							/>
						))}
					</div>
					{(onFork || onNavigateTree) && (
						<div className="mt-1.5 flex items-center gap-3 border-t border-line/70 px-1.5 pt-1.5 text-[11px] text-subtle">
							{onFork && (
								<button
									type="button"
									onClick={() => onFork(block.lastEntryId)}
									className="hover:text-ink"
									data-worklog-fork={block.lastEntryId}
								>
									Fork here
								</button>
							)}
							{onNavigateTree && (
								<button
									type="button"
									onClick={() => onNavigateTree(block.lastEntryId)}
									className="hover:text-ink"
									data-worklog-navigate={block.lastEntryId}
								>
									Navigate branch
								</button>
							)}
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
	/** Optional controlled expanded state carried into `WorklogGroupView` upon `entry_appended`. */
	expanded?: boolean;
	onExpandedChange?: (expanded: boolean) => void;
	/** Stable turn key passed back to `onToggleExpanded` to avoid per-item inline closures. */
	turnKey?: string;
	onToggleExpanded?: (turnKey: string, expanded: boolean) => void;
}

/**
 * Default-folded live streaming thinking row for `AgentThreadView` and `ConversationsView`.
 * Expands/collapses cleanly in 1 click at any time without jumping open while tokens arrive.
 */
export const StreamingThinkingBlock = memo(function StreamingThinkingBlock({
	thinking,
	durationMs,
	tokens,
	defaultExpanded = false,
	expanded: controlledExpanded,
	onExpandedChange,
	turnKey,
	onToggleExpanded,
}: StreamingThinkingBlockProps) {
	const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultExpanded);
	const isControlled = controlledExpanded !== undefined;
	const open = isControlled ? controlledExpanded : uncontrolledOpen;
	const preview = truncateLine(thinking, 76);

	const handleOpenChange = (next: boolean) => {
		if (!isControlled) setUncontrolledOpen(next);
		onExpandedChange?.(next);
		if (turnKey !== undefined) onToggleExpanded?.(turnKey, next);
	};

	return (
		<Collapsible
			open={open}
			onOpenChange={handleOpenChange}
			className="space-y-1"
			data-thinking-block=""
			data-thinking-expanded={open ? "true" : "false"}
		>
			<CollapsibleTrigger
				type="button"
				data-thinking-trigger=""
				className="group/wl -ml-1.5 inline-flex max-w-full min-h-[24px] items-center gap-2 rounded-[5px] px-1.5 py-0.5 text-left text-[12px] text-subtle outline-none transition-colors duration-100 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
			>
				<ChevronGlyph open={open} size={10} />
				<StatusGlyph mark="working" size={11} />
				<span className="shrink-0 font-medium text-ink tnum">
					{durationMs !== undefined ? `Thinking ${formatSpan(durationMs)}` : "Thinking"}
				</span>
				{!open && preview && <span className="min-w-0 truncate text-[11px] text-subtle">{preview}</span>}
				<span className="flex shrink-0 items-center gap-2 text-[11px] text-subtle tnum">
					{tokens !== undefined && <span className="font-mono">{formatCount(tokens)} tok</span>}
					<span className="opacity-0 transition-opacity duration-100 group-hover/wl:opacity-100 group-focus-visible/wl:opacity-100">
						{open ? "Collapse" : "Expand"}
					</span>
				</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-thinking-body="">
				<div className="ml-[5px] border-l border-line py-1 pl-3.5">
					<ThinkingScrollBody text={thinking} open={open} isLive />
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
});

/**
 * Default-folded live streaming shell command row for `AgentThreadView`.
 */
export const StreamingBashBlock = memo(function StreamingBashBlock({
	id,
	command,
	stdout,
	stderr,
	defaultExpanded = false,
}: {
	id: string;
	command?: string;
	stdout: string;
	stderr: string;
	defaultExpanded?: boolean;
}) {
	const [open, setOpen] = useState(defaultExpanded);
	const summary = truncateLine(command ?? "bash", 80);

	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			className="space-y-1"
			data-bash-stream={id}
			data-bash-expanded={open ? "true" : "false"}
		>
			<CollapsibleTrigger
				type="button"
				data-bash-trigger=""
				className="-mx-2 flex min-h-[28px] w-[calc(100%+16px)] items-center gap-2.5 rounded-[4px] px-2 py-1 text-left text-[12px] text-muted outline-none transition-colors duration-100 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
			>
				<ChevronGlyph open={open} size={10} />
				<StatusGlyph mark="working" size={11} />
				<span className="shrink-0 font-medium text-ink">Bash</span>
				<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">{summary}</span>
				<span className="ml-auto shrink-0 text-[11px] text-subtle">{open ? "Collapse" : "Expand"}</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-bash-body="">
				<div className="ml-[5px] space-y-2 border-l border-line py-1 pl-3.5">
					{command && <CodeBlock code={command} language="bash" wrap />}
					{stdout && <OutputBlock text={stdout} />}
					{stderr && (
						<pre className="max-h-60 overflow-auto rounded-[4px] border border-red/25 bg-red-soft p-2 font-mono text-[12px] whitespace-pre-wrap text-red">
							{stderr}
						</pre>
					)}
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
});
