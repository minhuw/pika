import { GitBranch, GitFork } from "lucide-react";
import { memo, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CliToolLogo, classifyCliToolLogo, formatMcpServerName } from "../../components/CliToolLogo";
import { CodeBlock, OutputBlock } from "../../components/code";
import { FileTypeIcon, formatFileLinkTitle } from "../../components/FileTypeIcon";
import { Icon, uiIcon } from "../../components/icons";
import { MarkdownFileOpenerContext, MarkdownFileResolverContext, type MarkdownFileTarget } from "../../components/Markdown";
import { StreamingMarkdown } from "../../components/StreamingMarkdown";
import { Button, cn, IconButton, Pressable } from "../../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { parseEpochMs } from "../../lib/epoch";
import { formatCount } from "../../lib/format";
import { cliToneForCommand, extractBashCommands } from "../../lib/shell-commands";
import type { ImageContent, TextContent, ToolCall, ToolResultMessage } from "../../lib/types";
import { asRecord } from "../../session/timeline";
import { parseBashOutput } from "../../session/tools/bash";
import { editDiffCounts, findToolRenderer, parseToolName } from "../../session/tools/registry";
import { argNumber, argString, Chevron } from "../../session/tools/shared";
import { AlignedSpan, resolveToolCallSummary, resolveToolDurationMs, TranscriptToolRow } from "../../session/transcript";
import { formatSpan } from "../../trace/format";
import { firstStringArg } from "../../trace/kinds";
import { tip } from "../chrome/Tooltips";
import {
	type AgentAttachEntry,
	type AgentImage,
	type OversizedSessionEntryStub,
	type PendingAgentUIRequest,
	type SessionEntryRecord,
	sanitize,
} from "../contract";
import {
	type CollaborationEvent,
	collaborationDedupeKey,
	collaborationFromEntry,
	collaborationFromFailedRelayTool,
	collectRelayExpiredIds,
	reconcileCollaborationDelivery,
	withCollaborationExpiry,
} from "./collaboration";
import { type PaneMark, StatusGlyph } from "./status";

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
	mcpCount?: number;
	thinkingDurationMs?: number;
	toolDurationMs?: number;
	diffAdded?: number;
	diffRemoved?: number;
	/** Outbound collaboration sends recorded while this worklog ran. */
	collaboration?: CollaborationEvent[];
}

export interface AssistantProseItem {
	kind: "assistant";
	id: string;
	entry: SessionEntryRecord;
	text: string;
	images: AgentImage[];
}
export interface PassthroughEntryItem {
	kind: "entry";
	id: string;
	entry: AgentAttachEntry;
}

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

export interface CollaborationItem {
	kind: "collaboration";
	id: string;
	event: CollaborationEvent;
}

export type TranscriptGroupItem = WorklogBlock | AssistantProseItem | ApprovalResolutionItem | PassthroughEntryItem | CollaborationItem;

const APPROVAL_RESOLUTION_METHODS: ReadonlySet<PendingAgentUIRequest["method"]> = new Set([
	"select",
	"confirm",
	"input",
	"editor",
	"diff_review",
	"findings_picker",
	"herder_review",
	"ask_user",
]);
const APPROVAL_OUTCOME_TONES: ReadonlySet<ApprovalResolutionItem["outcomeTone"]> = new Set(["positive", "neutral", "negative"]);
const SUMMARY_TRIGGER_CLASS =
	"group/wl -ml-1.5 inline-flex max-w-full min-h-6 items-center gap-2 rounded-xs px-1.5 py-0.5 text-left text-meta text-subtle outline-none transition-colors duration-100 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph";
const STEP_TRIGGER_CLASS =
	"group/step flex min-h-7 w-full items-center gap-2 rounded-xs px-1.5 text-left text-meta outline-none transition-colors duration-100 hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph";
const WORKLOG_PANEL_CLASS = "ml-[5px] border-l border-line py-1 pl-3.5";
const FILE_TOOL_IDS = new Set(["read", "edit", "write"]);
const READ_ONLY_TOOL_IDS = new Set(["read", "fff", "recall", "agents-md-lint"]);
const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "read_mcp_resource"]);
const READ_ONLY_BASH_RE =
	/^(?:git\s+(?:status|diff|log|show|branch|rev-parse)\b|sed\s+-n\b|head\b|tail\b|cat\b|rg\b|grep\b|ls\b|find\b|wc\b|curl\s+-s\b)/;

function isMcpToolName(name: string | undefined): boolean {
	if (!name) return false;
	return parseToolName(name).server !== undefined || MCP_RESOURCE_TOOLS.has(name);
}

export function parseMcpCall(call: ToolCall): { server: string; tool: string } | null {
	const parsed = parseToolName(call.name);
	if (parsed.server) return { server: parsed.server, tool: parsed.base };
	if (MCP_RESOURCE_TOOLS.has(call.name)) {
		return {
			server: argString(call, "server") ?? "mcp",
			tool: call.name === "list_mcp_resources" ? "list_resources" : "read_resource",
		};
	}
	return null;
}

/**
 * Extracts an explicit short heading from a thinking block only when the model wrote one
 * (e.g. `### Plan` or standalone bold opener `**Check CSS diff**`); returns `undefined` for plain prose.
 */
export function extractThinkingHeading(thinkingText: string | undefined): string | undefined {
	if (!thinkingText) return undefined;
	const firstLine = thinkingText
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find(Boolean);
	if (!firstLine) return undefined;
	const headingMatch = /^#{1,4}\s+(.+?)\s*#*$/.exec(firstLine);
	const boldMatch = /^\*\*([^*]+)\*\*\s*$/.exec(firstLine);
	const candidate = (headingMatch?.[1] ?? boldMatch?.[1])
		?.replace(/`([^`]+)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.trim();
	if (!candidate || candidate.length < 2 || candidate.length > 72) return undefined;
	if (/[,;:]$/.test(candidate)) return undefined;
	return candidate;
}

export type WorklogLayout = "flat" | "grouped" | "actions";

function normalizePosixDir(dir: string | undefined): string {
	if (!dir) return "";
	const norm = dir.replace(/\\/g, "/").trim();
	return norm === "/" ? "/" : norm.replace(/\/+$/, "");
}

/** Strips the active agent working directory prefix from an absolute path for readable worklog rows. */
export function stripCwdPrefix(rawPath: string, cwd?: string): string {
	const normCwd = normalizePosixDir(cwd);
	if (!normCwd || normCwd === "/") return rawPath;
	const normPath = rawPath.replace(/\\/g, "/");
	const prefix = `${normCwd}/`;
	if (normPath.startsWith(prefix)) return normPath.slice(prefix.length);
	return rawPath;
}

/** Splits a display path into muted directory prefix + highlighted basename while preserving full `textContent`. */
export function splitDisplayPath(displayPath: string): { dir?: string; base: string } {
	const slash = displayPath.lastIndexOf("/");
	if (slash < 0 || slash === displayPath.length - 1) return { base: displayPath };
	return { dir: displayPath.slice(0, slash + 1), base: displayPath.slice(slash + 1) };
}

/** Strips redundant leading `cd <cwd> && ` / `cd "<cwd>"; ` boilerplate from Bash one-liners. */
export function stripCwdFromBashCommand(command: string, cwd?: string): string {
	const normCwd = normalizePosixDir(cwd);
	if (!normCwd) return command;
	const escaped = normCwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`^cd\\s+(?:"${escaped}\\/?"|'${escaped}\\/?'|${escaped}\\/?)\\s*(?:&&|;)\\s*`);
	return command.replace(re, "");
}

export function resolveWorklogFilePath(rawPath: string | undefined, cwd: string | undefined): string | undefined {
	if (!rawPath) return undefined;
	const cleaned = rawPath
		.replace(/:\d+(?:-\d+)?$/, "")
		.replace(/\\/g, "/")
		.trim();
	if (!cleaned) return undefined;
	const normCwd = normalizePosixDir(cwd);
	const combined = cleaned.startsWith("/") ? cleaned : normCwd ? (normCwd === "/" ? `/${cleaned}` : `${normCwd}/${cleaned}`) : "";
	if (!combined.startsWith("/")) return undefined;
	const parts: string[] = [];
	for (const seg of combined.split("/")) {
		if (!seg || seg === ".") continue;
		if (seg === "..") parts.pop();
		else parts.push(seg);
	}
	return `/${parts.join("/")}`;
}

export function extractReadLineRange(call: ToolCall, rawSummary: string): { line?: number; endLine?: number } {
	const offset = argNumber(call, "offset", "startLine");
	const limit = argNumber(call, "limit");
	const explicitEnd = argNumber(call, "endLine");
	if (offset !== undefined && offset >= 1) {
		const line = Math.floor(offset);
		const endLine =
			explicitEnd !== undefined && explicitEnd >= line
				? Math.floor(explicitEnd)
				: limit !== undefined && limit > 0
					? line + Math.floor(limit) - 1
					: undefined;
		return { line, ...(endLine !== undefined ? { endLine } : {}) };
	}
	const suffix = /:(\d+)(?:-(\d+))?$/.exec(rawSummary);
	if (!suffix) return {};
	const line = Number.parseInt(suffix[1]!, 10);
	const endLine = suffix[2] ? Number.parseInt(suffix[2], 10) : undefined;
	return Number.isFinite(line) && line >= 1
		? { line, ...(endLine !== undefined && Number.isFinite(endLine) && endLine >= line ? { endLine } : {}) }
		: {};
}
const THINKING_FOLLOW_THRESHOLD_PX = 24;
const isOversizedStub = (entry: AgentAttachEntry): entry is OversizedSessionEntryStub => "oversized" in entry && entry.oversized === true;
const finiteNonNegative = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const cleanString = (value: unknown): string | undefined => (typeof value === "string" ? sanitize(value).trim() || undefined : undefined);

export function truncateLine(text: string, max = 88): string {
	const collapsed = (
		text
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find(Boolean) ?? ""
	)
		.replace(/\s+/g, " ")
		.trim();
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
		kind: "approval_resolution",
		id: rec.id,
		entryId: rec.id,
		entry: rec,
		requestId,
		method,
		title: cleanString(data.title) ?? "Approval request",
		outcomeTone: rawTone as ApprovalResolutionItem["outcomeTone"],
		decisionLabel,
		...(summary ? { summary } : {}),
		...(note ? { note } : {}),
		...(path ? { path } : {}),
		...(tool ? { tool } : {}),
		resolvedAt: finiteNonNegative(data.resolvedAt) ?? 0,
	};
}

const TOOL_VERBS: ReadonlyMap<string, string> = new Map(
	(
		[
			["Read", ["read", "read_file", "view_file", "cat"]],
			["Edited", ["edit", "edit_file", "multi_edit", "replace_file_content", "patch"]],
			["Wrote", ["write", "write_file", "create_file"]],
			["Ran", ["bash", "shell", "run_command", "exec", "terminal"]],
			["Searched", ["grep", "rg", "ripgrep", "search", "grep_search", "find_in_files", "ffgrep", "multi_grep", "fff-multi-grep"]],
			["Found", ["find", "fffind", "find_files", "glob", "ls", "list_dir", "find_by_name"]],
			["Searched web", ["web_search", "search_web"]],
			["Fetched", ["fetch", "web_fetch", "read_url"]],
			["Browser", ["agent_browser", "browser"]],
			["Desktop", ["agent_desktop"]],
			["Delegated", ["subagent", "invoke_subagent", "delegate"]],
			["Listed documents", ["document_list"]],
			["Created document", ["document_create"]],
			["Read document", ["document_read"]],
			["Read document links", ["document_links"]],
			["Viewed document", ["document_picture"]],
			["Updated document", ["document_script"]],
			["Edited document", ["document_edit"]],
			["Checked document output", ["document_output"]],
			["Read comments", ["document_comments"]],
			["Replied to comment", ["document_reply"]],
			["Added file to document", ["document_upload"]],
		] as const
	).flatMap(([verb, names]) => names.map((name) => [name, verb] as const)),
);

/** Extracts a concise verb + 1-line target summary from a tool call name and arguments. */
export function summarizeToolCall(rawName: string, rawArgs: unknown): { verb: string; summary: string } {
	const name = sanitize(rawName).trim() || "tool";
	const args = parseArgsObject(rawArgs);
	const verb = TOOL_VERBS.get(name.toLowerCase());
	const path = firstStringField(args, ["path", "file_path", "filePath", "file", "target", "dir", "directory"]);
	const pattern = firstStringField(args, ["pattern", "query", "regex", "search", "text"]);
	const rawStringArg = typeof rawArgs === "string" ? sanitize(rawArgs) : "";

	if (verb === "Read") {
		let target = path ?? "";
		if (args && target) {
			const start = typeof args.offset === "number" ? args.offset : typeof args.startLine === "number" ? args.startLine : undefined;
			const end =
				typeof args.endLine === "number"
					? args.endLine
					: start !== undefined && typeof args.limit === "number"
						? start + args.limit - 1
						: undefined;
			if (start !== undefined) target += end !== undefined ? `:${start}-${end}` : `:${start}`;
		}
		return { verb, summary: truncateLine(target) };
	}
	if (verb === "Searched") {
		const patterns = Array.isArray(args?.patterns) ? args.patterns.filter((p): p is string => typeof p === "string") : [];
		const effectivePattern = pattern ?? (patterns.length > 0 ? patterns.join(" | ") : undefined);
		const scope = path ?? firstStringField(args, ["constraints"]);
		return {
			verb,
			summary: truncateLine(effectivePattern ? (scope ? `${effectivePattern} in ${scope}` : effectivePattern) : (scope ?? "")),
		};
	}
	if (verb === "Browser" || verb === "Desktop") {
		const argv = Array.isArray(args?.argv) ? args.argv.filter((a): a is string => typeof a === "string").join(" ") : undefined;
		return { verb, summary: truncateLine(argv || firstStringField(args, ["action", "command", "url", "selector"]) || "") };
	}

	const renderer = findToolRenderer(name);
	const rendererSummary =
		renderer.id !== "generic" && args ? renderer.summary?.({ type: "toolCall", id: "summary", name, arguments: args }) : undefined;
	if (!verb && rendererSummary !== undefined) {
		return { verb: renderer.label ? renderer.label(parseToolName(name)) : name, summary: truncateLine(rendererSummary) };
	}

	const fallback =
		rendererSummary ??
		(verb === "Delegated" ? firstStringField(args, ["task", "prompt", "name", "agent", "role"]) : undefined) ??
		(verb === "Found" ? (pattern ?? path) : undefined) ??
		path ??
		firstStringField(args, ["command", "cmd", "script", "url", "href", "name", "id", "title", "message", "label", "room", "topic"]) ??
		pattern ??
		firstStringArg(args) ??
		rawStringArg;
	return { verb: verb ?? name, summary: truncateLine(fallback ?? "") };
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
			thinkingBlocks.push({
				thinking: item.thinking.trim(),
				...(durationMs !== undefined ? { durationMs } : {}),
				...(tokens !== undefined ? { tokens } : {}),
			});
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
	const call: ToolCall = {
		type: "toolCall",
		id: step.toolCallId || step.id,
		name,
		arguments: step.argsObject ?? parseArgsObject(step.argsText) ?? {},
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

	return {
		call,
		result: {
			role: "toolResult",
			toolCallId: call.id,
			toolName: name,
			content,
			...(step.resultDetails !== undefined ? { details: step.resultDetails } : {}),
			isError: step.status === "error",
			timestamp: step.finishedAt ?? 0,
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
	let thinkingCount = 0,
		toolCount = 0,
		mcpCount = 0,
		thinkingDurationTotal = 0,
		toolDurationTotal = 0,
		diffAdded = 0,
		diffRemoved = 0;
	let hasThinkingDuration = false,
		hasToolDuration = false;

	for (const step of steps) {
		if (step.kind === "thinking") {
			thinkingCount += 1;
			const dur = finiteNonNegative(step.thinkingDurationMs ?? step.durationMs);
			if (dur !== undefined) {
				thinkingDurationTotal += dur;
				hasThinkingDuration = true;
			}
		} else {
			toolCount += 1;
			if (isMcpToolName(step.toolName)) mcpCount += 1;
			const dur = finiteNonNegative(step.durationMs);
			if (dur !== undefined) {
				toolDurationTotal += dur;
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
		mcpCount,
		thinkingDurationMs: hasThinkingDuration ? thinkingDurationTotal : undefined,
		toolDurationMs: hasToolDuration ? toolDurationTotal : undefined,
		diffAdded,
		diffRemoved,
	};
}

function resolveWorklogStats(block: WorklogBlock) {
	if (
		block.thinkingCount !== undefined &&
		block.toolCount !== undefined &&
		block.mcpCount !== undefined &&
		block.diffAdded !== undefined &&
		block.diffRemoved !== undefined
	) {
		return {
			thinkingCount: block.thinkingCount,
			toolCount: block.toolCount,
			mcpCount: block.mcpCount,
			thinkingDurationMs: block.thinkingDurationMs,
			toolDurationMs: block.toolDurationMs,
			diffAdded: block.diffAdded,
			diffRemoved: block.diffRemoved,
		};
	}
	return summarizeWorklogSteps(block.steps);
}

function finalizeWorklog(draft: { steps: WorklogStep[]; entryIds: string[]; collaboration?: CollaborationEvent[] }): WorklogBlock {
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
		mcpCount: stats.mcpCount,
		...(stats.thinkingDurationMs !== undefined ? { thinkingDurationMs: stats.thinkingDurationMs } : {}),
		...(stats.toolDurationMs !== undefined ? { toolDurationMs: stats.toolDurationMs } : {}),
		diffAdded: stats.diffAdded,
		diffRemoved: stats.diffRemoved,
		...(draft.collaboration && draft.collaboration.length > 0 ? { collaboration: draft.collaboration } : {}),
	};
}

function refreshFinalizedWorklog(block: WorklogBlock): void {
	let errorCount = 0;
	let hasPending = false;
	for (const step of block.steps) {
		if (step.status === "error") errorCount += 1;
		else if (step.status === "running") hasPending = true;
	}
	const stats = summarizeWorklogSteps(block.steps);
	block.errorCount = errorCount;
	block.hasPending = hasPending;
	block.thinkingCount = stats.thinkingCount;
	block.toolCount = stats.toolCount;
	block.mcpCount = stats.mcpCount;
	if (stats.thinkingDurationMs !== undefined) block.thinkingDurationMs = stats.thinkingDurationMs;
	else delete block.thinkingDurationMs;
	if (stats.toolDurationMs !== undefined) block.toolDurationMs = stats.toolDurationMs;
	else delete block.toolDurationMs;
	block.diffAdded = stats.diffAdded;
	block.diffRemoved = stats.diffRemoved;
}

interface OpenWorklogDraft {
	steps: WorklogStep[];
	entryIds: string[];
	pendingByCallId: Map<string, WorklogStep>;
	pendingByToolName: Map<string, WorklogStep[]>;
	collaboration?: CollaborationEvent[];
}

type ParsedTranscriptEntry =
	| { kind: "passthrough"; item: PassthroughEntryItem }
	| { kind: "approval"; item: ApprovalResolutionItem }
	| { kind: "collaboration"; event: CollaborationEvent }
	| {
			kind: "assistant";
			entryId: string;
			proseItem?: AssistantProseItem;
			thinkingTemplates: readonly WorklogStep[];
			toolTemplates: readonly WorklogStep[];
	  }
	| {
			kind: "toolResult";
			entryId: string;
			toolCallId?: string;
			toolName: string;
			toolNameLower: string;
			isError: boolean;
			resultText: string;
			resultContent: Array<TextContent | ImageContent>;
			resultDetails: unknown;
			resultTime?: number;
			explicitDuration?: number;
			fallbackStepTemplate: WorklogStep;
	  }
	| { kind: "other"; item: PassthroughEntryItem };

const parsedEntryCache = new WeakMap<AgentAttachEntry, ParsedTranscriptEntry>();
const groupedArrayCache = new WeakMap<readonly AgentAttachEntry[], TranscriptGroupItem[]>();

interface IncrementalGroupCache {
	entries: readonly AgentAttachEntry[];
	settledEntryCount: number;
	settledItems: readonly TranscriptGroupItem[];
	settledCollaborationIds: ReadonlySet<string>;
}

const incrementalGroupPrefixCache = new WeakMap<AgentAttachEntry, IncrementalGroupCache>();

function parseTranscriptEntry(entry: AgentAttachEntry): ParsedTranscriptEntry {
	const cached = parsedEntryCache.get(entry);
	if (cached) return cached;

	let parsed: ParsedTranscriptEntry;
	if (isOversizedStub(entry)) {
		parsed = { kind: "passthrough", item: { kind: "entry", id: entry.id, entry } };
		parsedEntryCache.set(entry, parsed);
		return parsed;
	}
	const rec = entry as SessionEntryRecord;
	if (rec.type === "compaction") {
		parsed = { kind: "passthrough", item: { kind: "entry", id: rec.id, entry: rec } };
		parsedEntryCache.set(entry, parsed);
		return parsed;
	}
	const collaboration = collaborationFromEntry(entry);
	if (collaboration) {
		parsed = { kind: "collaboration", event: collaboration };
		parsedEntryCache.set(entry, parsed);
		return parsed;
	}
	const approvalResolution = parseApprovalResolutionEntry(rec);
	if (approvalResolution) {
		parsed = { kind: "approval", item: approvalResolution };
		parsedEntryCache.set(entry, parsed);
		return parsed;
	}
	const msg = asRecord(rec.message);
	const role = typeof msg?.role === "string" ? msg.role : rec.type;
	if (role === "user") {
		parsed = { kind: "passthrough", item: { kind: "entry", id: rec.id, entry: rec } };
		parsedEntryCache.set(entry, parsed);
		return parsed;
	}
	if (role === "assistant") {
		const { text, thinkingBlocks, images, toolCalls } = extractMessageContent(msg?.content);
		const callTime = parseEpochMs(msg?.timestamp) ?? parseEpochMs(rec.timestamp);
		const usage = asRecord(msg?.usage);
		const msgThinkingDuration = finiteNonNegative(msg?.thinkingDurationMs) ?? finiteNonNegative(msg?.thinkingMs);
		const msgThinkingTokens =
			finiteNonNegative(usage?.thinking) ??
			finiteNonNegative(usage?.thinkingTokens) ??
			finiteNonNegative(usage?.reasoningTokens) ??
			finiteNonNegative(msg?.thinkingTokens);

		const thinkingTemplates: WorklogStep[] = thinkingBlocks.map((tb, idx) => {
			const thinkingDurationMs = tb.durationMs ?? (idx === 0 ? msgThinkingDuration : undefined);
			const thinkingTokens = tb.tokens ?? (idx === 0 ? msgThinkingTokens : undefined);
			return {
				id: `${rec.id}:thinking:${idx}`,
				kind: "thinking",
				entryId: rec.id,
				verb: "Thought",
				summary: truncateLine(tb.thinking) || "Reasoning",
				thinkingText: tb.thinking,
				...(thinkingDurationMs !== undefined ? { thinkingDurationMs } : {}),
				...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
				status: "done",
			};
		});

		const proseItem: AssistantProseItem | undefined =
			text.trim().length > 0 || images.length > 0 ? { kind: "assistant", id: rec.id, entry: rec, text, images } : undefined;

		const toolTemplates: WorklogStep[] = toolCalls.map((tc, idx) => {
			const { verb, summary } = summarizeToolCall(tc.name, tc.args);
			const argsObject = parseArgsObject(tc.args);
			const rawArgsText = !argsObject && typeof tc.args === "string" ? tc.args.trim() || undefined : undefined;
			const diffStats = computeStepDiffStats(tc.name, argsObject);
			return {
				id: `${rec.id}:tool:${tc.id || idx}`,
				kind: "tool",
				entryId: rec.id,
				toolCallId: tc.id,
				toolName: tc.name,
				verb,
				summary,
				...(argsObject ? { argsObject } : {}),
				...(rawArgsText ? { argsText: rawArgsText } : {}),
				...(diffStats ? { diffStats } : {}),
				...(callTime !== undefined ? { startedAt: callTime } : {}),
				status: "running",
			};
		});

		parsed = {
			kind: "assistant",
			entryId: rec.id,
			...(proseItem ? { proseItem } : {}),
			thinkingTemplates,
			toolTemplates,
		};
		parsedEntryCache.set(entry, parsed);
		return parsed;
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
		const fallbackStepTemplate: WorklogStep = {
			id: `${rec.id}:result`,
			kind: "tool",
			entryId: rec.id,
			resultEntryId: rec.id,
			...(toolCallId ? { toolCallId } : {}),
			toolName,
			verb: summarizeToolCall(toolName, undefined).verb,
			summary: isError ? truncateLine(resultText) || "Error" : "",
			...(resultText ? { resultText } : {}),
			...(resultContent.length > 0 ? { resultContent } : {}),
			...(resultDetails !== undefined ? { resultDetails } : {}),
			...(explicitDuration !== undefined ? { durationMs: explicitDuration } : {}),
			...(resultTime !== undefined ? { finishedAt: resultTime } : {}),
			status: isError ? "error" : "done",
		};
		parsed = {
			kind: "toolResult",
			entryId: rec.id,
			...(toolCallId ? { toolCallId } : {}),
			toolName,
			toolNameLower: toolName.toLowerCase(),
			isError,
			resultText,
			resultContent,
			resultDetails,
			...(resultTime !== undefined ? { resultTime } : {}),
			...(explicitDuration !== undefined ? { explicitDuration } : {}),
			fallbackStepTemplate,
		};
		parsedEntryCache.set(entry, parsed);
		return parsed;
	}

	parsed = { kind: "other", item: { kind: "entry", id: rec.id, entry: rec } };
	parsedEntryCache.set(entry, parsed);
	return parsed;
}

function registerPendingToolStep(wl: OpenWorklogDraft, step: WorklogStep): void {
	if (step.toolCallId && !wl.pendingByCallId.has(step.toolCallId)) {
		wl.pendingByCallId.set(step.toolCallId, step);
	}
	const lower = step.toolName?.toLowerCase();
	if (lower) {
		let queue = wl.pendingByToolName.get(lower);
		if (!queue) {
			queue = [];
			wl.pendingByToolName.set(lower, queue);
		}
		queue.push(step);
	}
}

function matchPendingToolStep(wl: OpenWorklogDraft, toolCallId: string | undefined, toolNameLower: string): WorklogStep | undefined {
	if (toolCallId) {
		const byId = wl.pendingByCallId.get(toolCallId);
		if (byId && byId.resultEntryId === undefined) {
			wl.pendingByCallId.delete(toolCallId);
			return byId;
		}
	}
	const queue = wl.pendingByToolName.get(toolNameLower);
	if (!queue) return undefined;
	while (queue.length > 0) {
		const candidate = queue.shift()!;
		if (candidate.resultEntryId === undefined) {
			if (candidate.toolCallId && wl.pendingByCallId.get(candidate.toolCallId) === candidate) {
				wl.pendingByCallId.delete(candidate.toolCallId);
			}
			return candidate;
		}
	}
	return undefined;
}

/** Groups consecutive thinking blocks, tool calls, and matching tool results into `WorklogBlock` items. */
export function groupTranscriptEntries(entries: readonly AgentAttachEntry[]): TranscriptGroupItem[] {
	if (entries.length === 0) return [];
	const exactHit = groupedArrayCache.get(entries);
	if (exactHit) return exactHit;

	const expiredIds = collectRelayExpiredIds(entries);
	const firstEntry = entries[0]!;
	const prefixHit = incrementalGroupPrefixCache.get(firstEntry);
	let startIndex = 0;
	let items: TranscriptGroupItem[] = [];
	let seenCollaborationIds = new Set<string>();
	if (prefixHit && prefixHit.settledEntryCount > 0 && entries.length >= prefixHit.settledEntryCount) {
		let matchesPrefix = true;
		for (let i = 0; i < prefixHit.settledEntryCount; i++) {
			if (entries[i] !== prefixHit.entries[i]) {
				matchesPrefix = false;
				break;
			}
		}
		if (matchesPrefix) {
			items = prefixHit.settledItems.slice();
			seenCollaborationIds = new Set(prefixHit.settledCollaborationIds);
			startIndex = prefixHit.settledEntryCount;
		}
	}

	let openWorklog: OpenWorklogDraft | null = null;
	const deferredAfterWorklog: ApprovalResolutionItem[] = [];
	let settledEntryCount = startIndex;
	let settledItemCount = items.length;
	let settledCollaborationIds: ReadonlySet<string> = new Set(seenCollaborationIds);
	let clonedCollaborationSize = seenCollaborationIds.size;
	const crossPendingByCallId = new Map<string, { step: WorklogStep; block: WorklogBlock }>();
	interface OutboundBinding {
		current: CollaborationEvent;
		set: (next: CollaborationEvent) => void;
	}
	const outboundBindings = new Map<string, OutboundBinding>();

	const ensureWorklog = (): OpenWorklogDraft =>
		(openWorklog ??= { steps: [], entryIds: [], pendingByCallId: new Map(), pendingByToolName: new Map() });
	const hasOpenSteps = () => (openWorklog?.steps.length ?? 0) > 0;
	const recordEntryId = (wl: OpenWorklogDraft, id: string) => {
		if (wl.entryIds[wl.entryIds.length - 1] !== id) wl.entryIds.push(id);
	};
	const bindOutboundEvent = (event: CollaborationEvent, replace: (next: CollaborationEvent, previous: CollaborationEvent) => void) => {
		const binding: OutboundBinding = {
			current: event,
			set: (next) => {
				const previous = binding.current;
				if (next === previous) return;
				binding.current = next;
				replace(next, previous);
			},
		};
		outboundBindings.set(event.messageId ?? event.id, binding);
	};
	const reconcileOutboundResult = (details: unknown) => {
		const root = asRecord(details);
		if (!root) return;
		const sent = asRecord(root.sent) ?? root;
		const id = typeof sent.id === "string" ? sent.id : undefined;
		if (!id) return;
		const binding = outboundBindings.get(id);
		if (binding) binding.set(reconcileCollaborationDelivery(binding.current, details));
	};
	const flushWorklog = () => {
		if (openWorklog && openWorklog.steps.length > 0) {
			const draft = openWorklog;
			const block = finalizeWorklog(draft);
			items.push(block);
			// Pending tool calls survive intervening items (e.g. inbound relay receipts) so their later
			// result still resolves this step and any failed outbound collaboration strip.
			for (const step of draft.steps) {
				if (step.kind === "tool" && step.toolCallId && step.resultEntryId === undefined) {
					crossPendingByCallId.set(step.toolCallId, { step, block });
				}
			}
		}
		openWorklog = null;
		if (deferredAfterWorklog.length > 0) items.push(...deferredAfterWorklog.splice(0));
	};
	const pushPassthrough = (item: PassthroughEntryItem) => {
		flushWorklog();
		items.push(item);
	};
	const recordCollaboration = (event: CollaborationEvent): boolean => {
		const key = collaborationDedupeKey(event);
		if (seenCollaborationIds.has(key)) return false;
		seenCollaborationIds.add(key);
		return true;
	};
	const applyExpiredToItems = (targetItems: readonly TranscriptGroupItem[], ids: ReadonlySet<string>): TranscriptGroupItem[] =>
		targetItems.map((item) => {
			if (item.kind === "collaboration" && item.event.direction === "outbound") {
				const event = withCollaborationExpiry(item.event, ids);
				return event === item.event ? item : { ...item, event };
			}
			if (item.kind === "worklog" && item.collaboration) {
				let changed = false;
				const collaboration = item.collaboration.map((event) => {
					const next = withCollaborationExpiry(event, ids);
					if (next !== event) changed = true;
					return next;
				});
				return changed ? { ...item, collaboration } : item;
			}
			return item;
		});

	for (let i = startIndex; i < entries.length; i++) {
		const parsed = parseTranscriptEntry(entries[i]!);
		switch (parsed.kind) {
			case "passthrough":
				pushPassthrough(parsed.item);
				break;
			case "collaboration": {
				const event = parsed.event;
				if (!recordCollaboration(event)) break;
				if (event.direction === "outbound" && hasOpenSteps()) {
					const wl = ensureWorklog();
					recordEntryId(wl, event.entryId);
					const arr = (wl.collaboration ??= []);
					arr.push(event);
					bindOutboundEvent(event, (next, previous) => {
						const index = arr.indexOf(previous);
						if (index >= 0) arr[index] = next;
					});
				} else {
					flushWorklog();
					const collabItem: CollaborationItem = { kind: "collaboration", id: `collaboration:${event.id}`, event };
					items.push(collabItem);
					if (event.direction === "outbound") {
						bindOutboundEvent(event, (next) => {
							collabItem.event = next;
						});
					}
				}
				break;
			}
			case "approval":
				if (hasOpenSteps()) deferredAfterWorklog.push(parsed.item);
				else items.push(parsed.item);
				break;
			case "assistant": {
				if (parsed.thinkingTemplates.length > 0) {
					const wl = ensureWorklog();
					recordEntryId(wl, parsed.entryId);
					for (const step of parsed.thinkingTemplates) wl.steps.push(step);
				}
				if (parsed.proseItem) {
					flushWorklog();
					items.push(parsed.proseItem);
				}
				if (parsed.toolTemplates.length > 0) {
					const wl = ensureWorklog();
					recordEntryId(wl, parsed.entryId);
					for (const tpl of parsed.toolTemplates) {
						const step: WorklogStep = { ...tpl };
						wl.steps.push(step);
						registerPendingToolStep(wl, step);
					}
				}
				break;
			}
			case "toolResult": {
				let matched = openWorklog ? matchPendingToolStep(openWorklog, parsed.toolCallId, parsed.toolNameLower) : undefined;
				let owningBlock: WorklogBlock | undefined;
				if (!matched && parsed.toolCallId) {
					const cross = crossPendingByCallId.get(parsed.toolCallId);
					if (cross && cross.step.resultEntryId === undefined) {
						matched = cross.step;
						owningBlock = cross.block;
						crossPendingByCallId.delete(parsed.toolCallId);
					}
				}
				if (matched) {
					matched.resultEntryId = parsed.entryId;
					matched.status = parsed.isError ? "error" : "done";
					if (parsed.resultText) matched.resultText = parsed.resultText;
					if (parsed.resultContent.length > 0) matched.resultContent = parsed.resultContent;
					if (parsed.resultDetails !== undefined) matched.resultDetails = parsed.resultDetails;
					if (parsed.resultTime !== undefined) matched.finishedAt = parsed.resultTime;
					const dur = resolveToolDurationMs({
						explicitDurationMs: parsed.explicitDuration,
						startedAt: matched.startedAt,
						finishedAt: parsed.resultTime,
					});
					if (dur !== undefined) matched.durationMs = dur;
					if (owningBlock) {
						if (owningBlock.entryIds[owningBlock.entryIds.length - 1] !== parsed.entryId) owningBlock.entryIds.push(parsed.entryId);
						owningBlock.lastEntryId = parsed.entryId;
						refreshFinalizedWorklog(owningBlock);
					} else if (openWorklog) {
						recordEntryId(openWorklog, parsed.entryId);
					}
					reconcileOutboundResult(parsed.resultDetails);
					if (parsed.isError) {
						const failed = collaborationFromFailedRelayTool(matched.toolName, matched.argsObject, parsed.entryId, matched.toolCallId);
						if (failed && recordCollaboration(failed)) {
							if (owningBlock) {
								(owningBlock.collaboration ??= []).push(failed);
							} else {
								const wl = ensureWorklog();
								recordEntryId(wl, parsed.entryId);
								(wl.collaboration ??= []).push(failed);
							}
						}
					}
				} else {
					const wl = ensureWorklog();
					recordEntryId(wl, parsed.entryId);
					wl.steps.push(parsed.fallbackStepTemplate);
					reconcileOutboundResult(parsed.resultDetails);
				}
				break;
			}
			case "other":
				if (!openWorklog) items.push(parsed.item);
				break;
		}
		if (openWorklog === null && deferredAfterWorklog.length === 0 && crossPendingByCallId.size === 0) {
			settledEntryCount = i + 1;
			settledItemCount = items.length;
			if (seenCollaborationIds.size !== clonedCollaborationSize) {
				settledCollaborationIds = new Set(seenCollaborationIds);
				clonedCollaborationSize = seenCollaborationIds.size;
			}
		}
	}

	flushWorklog();
	const baseItems = items;
	// Cache the UNEXPIRED prefix BEFORE relay-notice expiry overlays so removing a notice never
	// leaves stale `Expired` copies behind in the shared prefix cache.
	if (settledEntryCount > 0) {
		incrementalGroupPrefixCache.set(firstEntry, {
			entries,
			settledEntryCount,
			settledItems: baseItems.slice(0, settledItemCount),
			settledCollaborationIds,
		});
	}
	const resultItems = expiredIds.size > 0 ? applyExpiredToItems(baseItems, expiredIds) : baseItems;
	groupedArrayCache.set(entries, resultItems);
	return resultItems;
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

const stepPaneMark = (step: WorklogStep, isLive: boolean): PaneMark =>
	step.status === "error" ? "error" : step.status === "running" ? (isLive ? "working" : "exited") : "done";

function stepLivePreview(step: WorklogStep): string {
	if (step.kind === "thinking") return step.summary;
	const { call } = stepToToolRenderProps(step);
	const renderer = findToolRenderer(call.name);
	const label = renderer.label ? renderer.label(parseToolName(call.name)) : step.toolName || step.verb;
	const summary = resolveToolCallSummary(call, step.summary);
	return summary ? `${label} ${summary}` : label;
}

function ThinkingScrollBody({ text, open, isLive }: { text: string; open: boolean; isLive: boolean }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const pinnedRef = useRef(true);
	const prevOpenRef = useRef(false);
	const scrollToEnd = useCallback(() => {
		const el = scrollRef.current;
		if (el) el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
	}, []);
	const handleScroll = useCallback(() => {
		const el = scrollRef.current;
		if (el) pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= THINKING_FOLLOW_THRESHOLD_PX;
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: text growth is the live resize that must follow.
	useLayoutEffect(() => {
		const wasOpen = prevOpenRef.current;
		prevOpenRef.current = open;
		if (!open || !isLive) return;
		if (!wasOpen) pinnedRef.current = true;
		if (!pinnedRef.current) return;
		scrollToEnd();
		if (!wasOpen && typeof requestAnimationFrame === "function") {
			const rafId = requestAnimationFrame(() => {
				if (pinnedRef.current) scrollToEnd();
			});
			return () => cancelAnimationFrame(rafId);
		}
	}, [open, isLive, scrollToEnd, text]);
	useEffect(() => {
		const scrollEl = scrollRef.current;
		if (!open || !isLive || !scrollEl || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => {
			if (pinnedRef.current) scrollToEnd();
		});
		ro.observe(scrollEl);
		if (contentRef.current) ro.observe(contentRef.current);
		return () => ro.disconnect();
	}, [open, isLive, scrollToEnd]);
	return (
		<div ref={scrollRef} onScroll={handleScroll} data-thinking-scroll="" className="max-h-72 overflow-auto pr-1 select-text">
			<div ref={contentRef}>
				<StreamingMarkdown text={text} streaming={isLive} showCursor={false} className="prose-thinking" />
			</div>
		</div>
	);
}

function useControllableOpen(
	controlled: boolean | undefined,
	defaultOpen: boolean,
	onOpenChange?: (open: boolean) => void,
	turnKey?: string,
	onToggleExpanded?: (turnKey: string, expanded: boolean) => void,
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

export function WorklogThinkingRow({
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
	const visibleDuration = duration !== undefined && duration > 0 ? duration : undefined;
	const hasDetail = Boolean(step.thinkingText);
	const heading = useMemo(() => extractThinkingHeading(step.thinkingText), [step.thinkingText]);
	const rowContent = (
		<>
			<span className="inline-flex w-4 shrink-0 items-center justify-center" aria-hidden="true">
				{step.status === "running" && isLive ? (
					<StatusGlyph mark="working" size={14} />
				) : (
					<Icon name="sparkle" {...uiIcon(14)} className="text-hud-think/80 transition-colors group-hover/step:text-hud-think" />
				)}
			</span>
			<span className="shrink-0 font-medium text-hud-think/85 transition-colors group-hover/step:text-hud-think">
				{step.status === "running" && isLive ? "Thinking" : "Thought"}
			</span>
			<span className="flex min-w-0 flex-1 items-center gap-2 pr-1">
				{heading && (
					<span className="min-w-0 truncate text-meta text-muted transition-colors group-hover/step:text-ink" data-thinking-heading="">
						{heading}
					</span>
				)}
				{step.thinkingTokens !== undefined && (
					<span className="shrink-0 font-mono text-meta text-subtle tnum" data-step-tokens="">
						{formatCount(step.thinkingTokens)} tok
					</span>
				)}
			</span>
			{(hasDetail || visibleDuration !== undefined) && (
				<span className="ml-auto flex shrink-0 items-center justify-end gap-1.5 font-mono text-meta text-subtle tnum">
					<AlignedSpan ms={visibleDuration} dataAttr />
					{hasDetail && (
						<span
							className={cn(
								"inline-flex w-3 shrink-0 items-center justify-center transition-opacity duration-100",
								!open && "opacity-0 group-hover/step:opacity-100 group-focus-visible/step:opacity-100",
							)}
						>
							<Chevron open={open} size={14} />
						</span>
					)}
				</span>
			)}
		</>
	);

	if (!hasDetail) {
		return (
			<div
				className="group/step flex min-h-7 items-center gap-2 rounded-xs px-1.5 text-meta text-muted"
				data-worklog-step={step.id}
				data-step-kind="thinking"
				data-step-status={step.status}
			>
				{rowContent}
			</div>
		);
	}

	return (
		<Collapsible open={open} onOpenChange={setOpen} data-worklog-step={step.id} data-step-kind="thinking" data-step-status={step.status}>
			<CollapsibleTrigger type="button" data-worklog-step-trigger={step.id} className={cn(STEP_TRIGGER_CLASS, "text-muted hover:text-ink")}>
				{rowContent}
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-worklog-step-detail={step.id}>
				{open && (
					<div className="mt-1 mb-1.5 ml-[13px] border-l border-line pl-3">
						<ThinkingScrollBody text={step.thinkingText ?? ""} open={open} isLive={isLive && step.status === "running"} />
					</div>
				)}
			</CollapsiblePanel>
		</Collapsible>
	);
}

function ToolEntityChip({ name, kind }: { name: string; kind: "bash" | "mcp" }) {
	const logoKind = classifyCliToolLogo(name);
	const displayLabel = kind === "mcp" ? formatMcpServerName(name) : name;
	const attrs = kind === "bash" ? { "data-bash-cli": name } : { "data-mcp-server-chip": name };
	const mcpClass = kind === "mcp" ? "cli-chip-mcp" : undefined;
	if (logoKind) {
		return (
			<span {...attrs} className={cn("cli-chip cli-chip-branded", mcpClass)}>
				<CliToolLogo kind={logoKind} size={14} />
				<span>{displayLabel}</span>
			</span>
		);
	}
	return (
		<span {...attrs} data-cli-tone={cliToneForCommand(name)} className={cn("cli-chip", mcpClass)}>
			{displayLabel}
		</span>
	);
}

function BashCliChips({ commands, max = 4 }: { commands: readonly string[]; max?: number }) {
	const visible = commands.slice(0, max);
	const overflow = commands.length - visible.length;
	return (
		<span className="inline-flex max-w-full min-w-0 items-center gap-1 overflow-hidden align-middle" data-bash-cli-list="">
			{visible.map((cmd) => (
				<ToolEntityChip key={cmd} name={cmd} kind="bash" />
			))}
			{overflow > 0 && <span className="shrink-0 font-mono text-meta text-subtle tnum">+{overflow}</span>}
		</span>
	);
}

function WorklogFileTargetLabel({
	displayPath,
	fileTarget,
	onOpenFile,
}: {
	displayPath: string;
	fileTarget?: MarkdownFileTarget;
	onOpenFile?: (target: MarkdownFileTarget) => void;
}) {
	const { dir, base } = splitDisplayPath(displayPath);
	if (onOpenFile && fileTarget) {
		return (
			<Pressable
				type="button"
				data-worklog-open-file={fileTarget.path}
				{...(fileTarget.line !== undefined ? { "data-worklog-open-line": String(fileTarget.line) } : {})}
				title={`Open ${formatFileLinkTitle(fileTarget)}`}
				onClick={() => onOpenFile(fileTarget)}
				className="group/file pointer-events-auto relative z-10 min-w-0 max-w-full shrink cursor-pointer truncate rounded-xs text-left font-mono text-meta outline-none transition-colors hover:underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph"
			>
				{dir && <span className="text-subtle transition-colors group-hover/file:text-blue/80">{dir}</span>}
				<span className="font-medium text-ink transition-colors group-hover/file:text-blue">{base}</span>
			</Pressable>
		);
	}
	return (
		<>
			{dir && <span className="text-subtle">{dir}</span>}
			<span className="font-medium text-ink">{base}</span>
		</>
	);
}

interface ToolRowDisplay {
	node: ReactNode;
	title?: string;
	fileIconPath?: string;
	hasTarget: boolean;
	interactive?: boolean;
	triggerAriaLabel?: string;
	isChips?: boolean;
}

function formatToolRowDisplay(
	rendererId: string,
	rawSummary: string | undefined,
	cwd: string | undefined,
	call: ToolCall,
	openFile: ((target: MarkdownFileTarget) => void) | undefined,
	resolveFile: ((rawPath: string) => string | undefined) | undefined,
): ToolRowDisplay {
	if (!rawSummary) return { node: undefined, hasTarget: false };
	if (FILE_TOOL_IDS.has(rendererId)) {
		const stripped = stripCwdPrefix(rawSummary, cwd);
		const iconPath = stripped.replace(/:\d+(?:-\d+)?$/, "");
		const absPath = resolveWorklogFilePath(rawSummary, cwd) ?? resolveFile?.(iconPath);
		const range = rendererId === "read" ? extractReadLineRange(call, rawSummary) : {};
		const fileTarget: MarkdownFileTarget | undefined = openFile && absPath ? { path: absPath, isDir: false, ...range } : undefined;
		const interactive = Boolean(fileTarget);
		return {
			node: <WorklogFileTargetLabel displayPath={stripped} fileTarget={fileTarget} onOpenFile={openFile} />,
			title: interactive ? undefined : rawSummary,
			fileIconPath: iconPath,
			hasTarget: true,
			interactive,
			triggerAriaLabel: interactive ? `Toggle ${rendererId} details for ${stripped}` : undefined,
		};
	}
	if (rendererId === "bash") {
		const cleaned = stripCwdFromBashCommand(rawSummary, cwd);
		const commands = extractBashCommands(rawSummary);
		if (commands.length > 0) {
			return {
				node: <BashCliChips commands={commands} />,
				title: cleaned || rawSummary,
				hasTarget: true,
				isChips: true,
			};
		}
		return {
			node: cleaned,
			title: rawSummary !== cleaned ? rawSummary : undefined,
			hasTarget: Boolean(cleaned),
		};
	}
	return { node: rawSummary, hasTarget: true };
}

function WorklogToolRow({ step, isLive, cwd }: { step: WorklogStep; isLive: boolean; cwd?: string }) {
	const [open, setOpen] = useState(false);
	const openFile = useContext(MarkdownFileOpenerContext);
	const resolveFile = useContext(MarkdownFileResolverContext);
	const { call, result } = useMemo(() => stepToToolRenderProps(step), [step]);
	const renderer = useMemo(() => findToolRenderer(call.name), [call.name]);
	const parsedName = useMemo(() => parseToolName(call.name), [call.name]);
	const mcp = useMemo(() => parseMcpCall(call), [call]);
	const label = mcp ? "MCP" : renderer.label ? renderer.label(parsedName) : step.toolName || step.verb;
	const rawSummary = renderer.summary?.(call) ?? step.summary;
	const summaryTone = renderer.summaryTone?.(call) ?? "muted";
	const metric = renderer.metric?.(call, result);
	const display = useMemo<ToolRowDisplay>(() => {
		if (mcp) {
			const argPreview = rawSummary || firstStringArg(call.arguments);
			return {
				node: (
					<span className="inline-flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden align-middle">
						<ToolEntityChip name={mcp.server} kind="mcp" />
						<span className="shrink-0 font-mono text-meta font-medium text-ink">{mcp.tool}</span>
						{argPreview && <span className="min-w-0 truncate font-mono text-meta text-subtle">{argPreview}</span>}
					</span>
				),
				title: `${mcp.server} / ${mcp.tool}${argPreview ? ` — ${argPreview}` : ""}`,
				hasTarget: true,
				isChips: true,
			};
		}
		return formatToolRowDisplay(renderer.id, rawSummary, cwd, call, openFile, resolveFile);
	}, [call, cwd, mcp, openFile, rawSummary, renderer.id, resolveFile]);
	const visibleDuration = step.durationMs !== undefined && step.durationMs > 0 ? step.durationMs : undefined;

	return (
		<TranscriptToolRow
			call={call}
			result={result}
			renderer={renderer}
			open={open}
			onOpenChange={setOpen}
			summary={display.node}
			summaryTitle={display.title}
			interactiveSummary={display.interactive}
			triggerAriaLabel={display.triggerAriaLabel}
			summaryClassName={cn(
				display.isChips ? "inline-flex items-center" : "text-meta",
				!display.isChips && (summaryTone === "blue" ? "text-blue" : renderer.id === "bash" ? "text-ink" : "text-muted"),
			)}
			inlineMetric={metric}
			durationMs={visibleDuration}
			durationDataAttr
			reserveDurationColumn
			alignDurationUnits
			chevronClassName={cn(
				"text-subtle transition-opacity duration-100",
				!open && "opacity-0 group-hover/step:opacity-100 group-focus-visible/step:opacity-100 group-has-[:focus-visible]/step:opacity-100",
			)}
			leading={
				<>
					<span className="inline-flex w-4 shrink-0 items-center justify-center" aria-hidden="true">
						{step.status === "error" || (step.status === "running" && isLive) ? (
							<StatusGlyph mark={stepPaneMark(step, isLive)} size={14} />
						) : mcp ? (
							<Icon name="plug" {...uiIcon(14)} className="text-subtle transition-colors group-hover/step:text-muted" />
						) : display.fileIconPath ? (
							<FileTypeIcon path={display.fileIconPath} size={14} />
						) : (
							<Icon name={renderer.icon} {...uiIcon(14)} className="text-subtle transition-colors group-hover/step:text-muted" />
						)}
					</span>
					<span
						className={cn(
							"shrink-0 font-medium transition-colors",
							step.status === "error" ? "text-red" : mcp || display.hasTarget ? "text-muted group-hover/step:text-ink" : "text-ink",
						)}
					>
						{label}
					</span>
				</>
			}
			trailingClassName="font-mono text-meta"
			triggerClassName={STEP_TRIGGER_CLASS}
			panelClassName="mt-1.5 mb-2 ml-[13px] border-l border-line pl-3"
			chevronSize={9}
			rootAttrs={{
				"data-worklog-step": step.id,
				"data-step-kind": "tool",
				"data-step-category": mcp ? "mcp" : "tool",
				...(mcp ? { "data-mcp-server": mcp.server } : {}),
				"data-step-status": step.status,
			}}
			triggerAttrs={{ "data-worklog-step-trigger": step.id }}
			panelAttrs={{ "data-worklog-step-detail": step.id }}
		/>
	);
}

type FlatStreamItem = { kind: "thinking"; step: WorklogStep; live: boolean } | { kind: "single"; step: WorklogStep } | BundledToolRun;

/**
 * Builds a flat peer stream of thinking notes and tool steps (never nesting tools underneath thoughts).
 * When `bundleTools` is true, consecutive `>= 2` compatible completed tools collapse into a 1-click expandable bundle.
 */
function buildFlatWorklogItems(
	steps: readonly WorklogStep[],
	options: {
		cwd?: string;
		bundleTools: boolean;
		includeThinking: boolean;
		liveThinkingStep?: WorklogStep;
		liveThinkingActive?: boolean;
	},
): FlatStreamItem[] {
	const out: FlatStreamItem[] = [];
	let pendingTools: WorklogStep[] = [];

	const flushTools = () => {
		if (pendingTools.length === 0) return;
		if (options.bundleTools) {
			for (const entry of groupConsecutiveTools(pendingTools, options.cwd)) {
				out.push(entry);
			}
		} else {
			for (const step of pendingTools) out.push({ kind: "single", step });
		}
		pendingTools = [];
	};

	for (const step of steps) {
		if (step.kind === "thinking") {
			if (!options.includeThinking) continue;
			flushTools();
			out.push({ kind: "thinking", step, live: false });
		} else {
			pendingTools.push(step);
		}
	}
	flushTools();

	if (options.liveThinkingStep && (options.includeThinking || options.liveThinkingActive)) {
		out.push({
			kind: "thinking",
			step: options.liveThinkingStep,
			live: Boolean(options.liveThinkingActive),
		});
	}
	return out;
}

type ToolBundleBucket = "edit" | "check" | "bash" | "mcp" | "board" | "worker" | null;

function classifyToolBucket(step: WorklogStep, cwd?: string): ToolBundleBucket {
	if (step.status !== "done") return null;
	const { call } = stepToToolRenderProps(step);
	if (isMcpToolName(call.name)) return "mcp";
	const renderer = findToolRenderer(call.name);
	if (renderer.id === "edit" || renderer.id === "write") return "edit";
	if (READ_ONLY_TOOL_IDS.has(renderer.id)) return "check";
	if (renderer.id === "worker") {
		const action = typeof step.argsObject?.action === "string" ? step.argsObject.action.toLowerCase() : "";
		return action === "status" || action === "wait" ? "check" : "worker";
	}
	if (renderer.id === "swarm-board") return "board";
	if (renderer.id === "bash") {
		const rawCmd = renderer.summary?.(call) ?? step.summary ?? "";
		const cleaned = stripCwdFromBashCommand(rawCmd, cwd).trim();
		return READ_ONLY_BASH_RE.test(cleaned) ? "check" : "bash";
	}
	return null;
}

interface BundledToolRun {
	kind: "bundle";
	id: string;
	bucket: Exclude<ToolBundleBucket, null>;
	steps: WorklogStep[];
}

type GroupedToolItem = { kind: "single"; step: WorklogStep } | BundledToolRun;

function groupConsecutiveTools(tools: readonly WorklogStep[], cwd?: string): GroupedToolItem[] {
	const out: GroupedToolItem[] = [];
	let i = 0;
	while (i < tools.length) {
		const first = tools[i]!;
		const bucket = classifyToolBucket(first, cwd);
		if (!bucket) {
			out.push({ kind: "single", step: first });
			i += 1;
			continue;
		}
		let j = i + 1;
		while (j < tools.length && classifyToolBucket(tools[j]!, cwd) === bucket) j += 1;
		if (j - i >= 2) {
			out.push({ kind: "bundle", id: `bundle:${first.id}:${j - i}`, bucket, steps: tools.slice(i, j) });
		} else {
			out.push({ kind: "single", step: first });
		}
		i = j;
	}
	return out;
}

const BUNDLE_META: Record<
	Exclude<ToolBundleBucket, null>,
	{ icon: "pencil" | "search" | "terminal" | "plug" | "sessions" | "agent"; noun: string }
> = {
	edit: { icon: "pencil", noun: "edits" },
	check: { icon: "search", noun: "checks" },
	bash: { icon: "terminal", noun: "commands" },
	mcp: { icon: "plug", noun: "MCP calls" },
	board: { icon: "sessions", noun: "board updates" },
	worker: { icon: "agent", noun: "worker actions" },
};

function WorklogBundleRow({ bundle, isLive, cwd }: { bundle: BundledToolRun; isLive: boolean; cwd?: string }) {
	const [open, setOpen] = useState(false);
	const openFile = useContext(MarkdownFileOpenerContext);
	const resolveFile = useContext(MarkdownFileResolverContext);
	const meta = BUNDLE_META[bundle.bucket];
	const {
		preview,
		singleFilePath,
		singleFileAbsPath,
		bashCommands,
		bashFullTitle,
		mcpServers,
		bashExitCode,
		totalDurationMs,
		diffAdded,
		diffRemoved,
	} = useMemo(() => {
		const labels: string[] = [];
		const filePaths = new Map<string, string>();
		const collectedBash: string[] = [];
		const collectedMcpServers: string[] = [];
		const bashRawLines: string[] = [];
		let dur = 0;
		let added = 0;
		let removed = 0;
		let allBashExitZero = bundle.bucket === "bash" && bundle.steps.length > 0;
		for (const step of bundle.steps) {
			if (step.durationMs && step.durationMs > 0) dur += step.durationMs;
			const diff =
				step.diffStats ??
				(step.toolName ? computeStepDiffStats(step.toolName, step.argsObject ?? parseArgsObject(step.argsText)) : undefined);
			if (diff) {
				added += diff.added;
				removed += diff.removed;
			}
			const { call, result } = stepToToolRenderProps(step);
			const mcpCall = parseMcpCall(call);
			if (mcpCall && bundle.bucket === "mcp") {
				if (!collectedMcpServers.includes(mcpCall.server)) collectedMcpServers.push(mcpCall.server);
				continue;
			}
			const renderer = findToolRenderer(call.name);
			if (allBashExitZero) {
				const parsed = result ? parseBashOutput(step.resultText ?? "", step.status === "error") : null;
				if (parsed?.exitCode !== 0) allBashExitZero = false;
			}
			const raw = renderer.summary?.(call) ?? step.summary;
			if (raw) {
				if (FILE_TOOL_IDS.has(renderer.id)) {
					const stripped = stripCwdPrefix(raw, cwd);
					const cleanDisplay = stripped.replace(/:\d+(?:-\d+)?$/, "");
					if (!filePaths.has(cleanDisplay)) filePaths.set(cleanDisplay, raw);
					const short = splitDisplayPath(stripped).base;
					if (short && !labels.includes(short)) labels.push(short);
				} else if (renderer.id === "bash") {
					const cleaned = stripCwdFromBashCommand(raw, cwd);
					if (cleaned) bashRawLines.push(cleaned);
					const extracted = extractBashCommands(raw);
					if (bundle.bucket === "bash") {
						for (const cmd of extracted) {
							if (!collectedBash.includes(cmd)) collectedBash.push(cmd);
						}
					} else if (extracted.length > 0) {
						for (const cmd of extracted) {
							if (!labels.includes(cmd)) labels.push(cmd);
						}
					} else {
						const short = truncateLine(cleaned, 26);
						if (short && !labels.includes(short)) labels.push(short);
					}
				} else {
					const short = truncateLine(raw, 26);
					if (short && !labels.includes(short)) labels.push(short);
				}
			}
		}
		const singleEntry = bundle.bucket === "edit" && filePaths.size === 1 ? [...filePaths.entries()][0] : undefined;
		const resolvedAbs = singleEntry ? (resolveWorklogFilePath(singleEntry[1], cwd) ?? resolveFile?.(singleEntry[0])) : undefined;
		return {
			preview: labels.slice(0, 4).join(", ") + (labels.length > 4 ? ", …" : ""),
			singleFilePath: singleEntry?.[0],
			singleFileAbsPath: resolvedAbs,
			bashCommands: collectedBash,
			bashFullTitle: bashRawLines.length > 0 ? bashRawLines.join("\n") : undefined,
			mcpServers: collectedMcpServers,
			bashExitCode: allBashExitZero ? 0 : undefined,
			totalDurationMs: dur > 0 ? dur : undefined,
			diffAdded: added,
			diffRemoved: removed,
		};
	}, [bundle.bucket, bundle.steps, cwd, resolveFile]);

	const singleFileTarget: MarkdownFileTarget | undefined =
		openFile && singleFilePath && singleFileAbsPath ? { path: singleFileAbsPath, isDir: false } : undefined;
	const interactive = Boolean(singleFileTarget);
	const isMcpBundle = bundle.bucket === "mcp";

	const mainContent = (
		<>
			<span className="inline-flex w-4 shrink-0 items-center justify-center" aria-hidden="true">
				{singleFilePath ? (
					<FileTypeIcon path={singleFilePath} size={14} />
				) : (
					<Icon name={meta.icon} {...uiIcon(14)} className="text-subtle group-hover/step:text-muted" />
				)}
			</span>
			<span className="shrink-0 font-medium tnum transition-colors text-muted group-hover/step:text-ink">
				{bundle.steps.length} {meta.noun}
			</span>
			<span className="flex min-w-0 flex-1 items-center gap-2 pr-1">
				{isMcpBundle && mcpServers.length > 0 ? (
					<span className="inline-flex max-w-full min-w-0 items-center gap-1 overflow-hidden align-middle">
						{mcpServers.slice(0, 4).map((server) => (
							<ToolEntityChip key={server} name={server} kind="mcp" />
						))}
						{mcpServers.length > 4 && <span className="shrink-0 font-mono text-meta text-subtle tnum">+{mcpServers.length - 4}</span>}
					</span>
				) : bundle.bucket === "bash" && bashCommands.length > 0 ? (
					<span className="inline-flex min-w-0 max-w-full items-center" title={bashFullTitle}>
						<BashCliChips commands={bashCommands} />
					</span>
				) : singleFilePath ? (
					<span className={cn("min-w-0 font-mono text-meta", interactive ? "flex max-w-full items-center" : "truncate text-subtle")}>
						<WorklogFileTargetLabel displayPath={singleFilePath} fileTarget={singleFileTarget} onOpenFile={openFile} />
					</span>
				) : preview ? (
					<span className="min-w-0 truncate font-mono text-meta text-subtle">{preview}</span>
				) : null}
				{(diffAdded > 0 || diffRemoved > 0) && (
					<span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-meta tnum">
						{diffAdded > 0 && <span className="text-green">+{formatCount(diffAdded)}</span>}
						{diffRemoved > 0 && <span className="text-red">-{formatCount(diffRemoved)}</span>}
					</span>
				)}
				{bashExitCode !== undefined && (
					<span
						title={`exit ${bashExitCode}`}
						aria-label={`exit ${bashExitCode}`}
						className="shrink-0 font-mono text-meta text-subtle tnum"
					>
						→ {bashExitCode}
					</span>
				)}
			</span>
		</>
	);

	const trailingContent = (
		<span
			className={cn(
				"ml-auto flex shrink-0 items-center justify-end gap-1.5 font-mono text-meta tnum",
				interactive && "pointer-events-none relative z-10",
			)}
		>
			<AlignedSpan ms={totalDurationMs} />
			<span
				className={cn(
					"inline-flex w-3 shrink-0 items-center justify-center text-subtle transition-opacity duration-100",
					!open &&
						"opacity-0 group-hover/step:opacity-100 group-focus-visible/step:opacity-100 group-has-[:focus-visible]/step:opacity-100",
				)}
			>
				<Chevron open={open} size={14} />
			</span>
		</span>
	);

	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			data-worklog-bundle={bundle.bucket}
			data-worklog-bundle-count={String(bundle.steps.length)}
		>
			{interactive ? (
				<div className={cn(STEP_TRIGGER_CLASS, "relative")}>
					<CollapsibleTrigger
						type="button"
						aria-label={`Toggle ${bundle.steps.length} ${meta.noun} for ${singleFilePath}`}
						className="absolute inset-0 cursor-pointer rounded-xs outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph"
					/>
					<span className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center gap-2">{mainContent}</span>
					{trailingContent}
				</div>
			) : (
				<CollapsibleTrigger type="button" className={STEP_TRIGGER_CLASS}>
					{mainContent}
					{trailingContent}
				</CollapsibleTrigger>
			)}
			<CollapsiblePanel className="my-0 py-0">
				{open && (
					<div className="my-0.5 ml-[13px] space-y-0.5 border-l border-line/80 pl-2.5">
						{bundle.steps.map((step) => (
							<WorklogToolRow key={step.id} step={step} isLive={isLive} cwd={cwd} />
						))}
					</div>
				)}
			</CollapsiblePanel>
		</Collapsible>
	);
}

export interface WorklogLiveActivity {
	/** Active streaming message id contributing to this ongoing worklog. */
	messageId: string;
	/** Live thinking text for the next step before its entry commits. */
	thinking?: string;
	/** True while thinking tokens are actively streaming (false once toolcall or prose starts). */
	thinkingActive?: boolean;
	/** Compact status label while tool-call arguments are streaming (e.g. `Preparing edit…`). */
	pendingToolsLabel?: string;
}

export interface WorklogGroupViewProps {
	block: WorklogBlock;
	isLive?: boolean;
	liveActivity?: WorklogLiveActivity;
	/** Active agent working directory; stripped from displayed file paths and `cd <cwd> && ` Bash commands. */
	cwd?: string;
	/** Visual arrangement of expanded steps: `flat` (peer stream with round breathing), `grouped` (flat + bundled consecutive tools), or `actions` (actions-first with inline thought toggle). */
	layout?: WorklogLayout;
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
	block,
	isLive = false,
	liveActivity,
	cwd,
	layout = "grouped",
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
	const [expanded, handleOpenChange] = useControllableOpen(
		controlledExpanded,
		defaultExpanded,
		onExpandedChange,
		turnKey ?? block.id,
		onToggleExpanded,
	);
	const [showActionsThinking, setShowActionsThinking] = useState(false);
	const stats = useMemo(() => resolveWorklogStats(block), [block]);
	const latestRunningStep = useMemo(() => {
		if (!isLive) return undefined;
		for (let i = block.steps.length - 1; i >= 0; i -= 1) {
			if (block.steps[i]!.status === "running") return block.steps[i];
		}
		return undefined;
	}, [block.steps, isLive]);
	const hasLiveThinking = Boolean(liveActivity?.thinking);
	const isThinkingLive = Boolean(isLive && liveActivity?.thinkingActive);
	const displayThinkingCount = stats.thinkingCount + (hasLiveThinking ? 1 : 0);
	const thinkingVerb = isThinkingLive || (isLive && stats.toolCount === 0 && !liveActivity?.pendingToolsLabel) ? "Thinking" : "Thought";
	const liveThinkingStep = useMemo<WorklogStep | undefined>(() => {
		if (!expanded || !liveActivity?.thinking) return undefined;
		const active = Boolean(isLive && liveActivity.thinkingActive);
		return {
			id: `${liveActivity.messageId}:live-thinking`,
			kind: "thinking",
			entryId: liveActivity.messageId,
			verb: active ? "Thinking" : "Thought",
			summary: truncateLine(liveActivity.thinking) || "Reasoning",
			thinkingText: liveActivity.thinking,
			status: active ? "running" : "done",
		};
	}, [expanded, isLive, liveActivity?.messageId, liveActivity?.thinking, liveActivity?.thinkingActive]);
	const livePreview = useMemo<{ text: string; mono: boolean } | undefined>(() => {
		if (!isLive || expanded) return undefined;
		if (liveActivity?.pendingToolsLabel) return { text: liveActivity.pendingToolsLabel, mono: false };
		if (liveActivity?.thinking && liveActivity.thinkingActive) {
			const line = truncateLine(liveActivity.thinking, 76);
			if (line) return { text: line, mono: false };
		}
		if (latestRunningStep) return { text: stepLivePreview(latestRunningStep), mono: true };
		return undefined;
	}, [expanded, isLive, latestRunningStep, liveActivity?.pendingToolsLabel, liveActivity?.thinking, liveActivity?.thinkingActive]);

	return (
		<Collapsible
			open={expanded}
			onOpenChange={handleOpenChange}
			className={cn("space-y-1 text-ink", className)}
			data-worklog-group=""
			data-worklog-id={block.id}
			data-worklog-live={isLive ? "true" : "false"}
			data-worklog-expanded={expanded ? "true" : "false"}
		>
			<CollapsibleTrigger type="button" data-worklog-summary="" className={SUMMARY_TRIGGER_CLASS}>
				<Chevron open={expanded} size={14} />
				{isLive ? <StatusGlyph mark="working" size={14} /> : block.errorCount > 0 ? <StatusGlyph mark="error" size={14} /> : null}

				{displayThinkingCount > 0 && (
					<span
						className={cn("shrink-0 font-medium tnum transition-colors", isLive ? "text-ink" : "text-muted group-hover/wl:text-ink")}
						data-worklog-thinking-summary=""
					>
						{!isThinkingLive && stats.thinkingDurationMs !== undefined && stats.thinkingDurationMs > 0
							? `${thinkingVerb} ${formatSpan(stats.thinkingDurationMs)}`
							: thinkingVerb}
					</span>
				)}

				{stats.toolCount > 0 &&
					(() => {
						const localToolCount = Math.max(0, stats.toolCount - stats.mcpCount);
						const durSuffix = stats.toolDurationMs !== undefined && stats.toolDurationMs > 0 ? `(${formatSpan(stats.toolDurationMs)})` : "";
						return (
							<>
								{localToolCount > 0 && (
									<span
										className={cn(
											"shrink-0 tnum transition-colors",
											displayThinkingCount === 0
												? "font-medium text-muted group-hover/wl:text-ink"
												: "text-subtle group-hover/wl:text-muted",
										)}
										data-worklog-tools-summary=""
									>
										{localToolCount} {localToolCount === 1 ? "tool" : "tools"}
										{stats.mcpCount === 0 && durSuffix ? ` ${durSuffix}` : ""}
									</span>
								)}
								{stats.mcpCount > 0 && (
									<span
										className="shrink-0 font-medium text-muted tnum transition-colors group-hover/wl:text-ink"
										data-worklog-mcp-summary=""
									>
										{stats.mcpCount} MCP
										{localToolCount === 0 && durSuffix ? ` ${durSuffix}` : ""}
									</span>
								)}
								{localToolCount > 0 && stats.mcpCount > 0 && durSuffix && (
									<span className="shrink-0 text-subtle tnum transition-colors group-hover/wl:text-muted">{durSuffix}</span>
								)}
							</>
						);
					})()}

				{(stats.diffAdded > 0 || stats.diffRemoved > 0) && (
					<span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-meta tnum" data-worklog-diff="">
						{stats.diffAdded > 0 && <span className="text-green">+{formatCount(stats.diffAdded)}</span>}
						{stats.diffRemoved > 0 && <span className="text-red">-{formatCount(stats.diffRemoved)}</span>}
					</span>
				)}

				{block.errorCount > 0 && (
					<span className="shrink-0 font-medium text-red tnum" data-worklog-errors="">
						{block.errorCount === 1 ? "1 error" : `${block.errorCount} errors`}
					</span>
				)}

				{livePreview && (
					<span className={cn("min-w-0 truncate text-meta text-subtle", livePreview.mono && "font-mono")} data-worklog-live-preview="">
						{livePreview.text}
					</span>
				)}

				<span
					className="shrink-0 text-meta text-subtle opacity-0 transition-opacity duration-100 group-hover/wl:opacity-100 group-focus-visible/wl:opacity-100"
					data-worklog-toggle-label=""
				>
					{expanded ? "Collapse" : "Expand"}
				</span>
			</CollapsibleTrigger>

			<CollapsiblePanel className="my-0 py-0" data-worklog-steps="" data-worklog-layout={layout}>
				{expanded && (
					<div className={cn(WORKLOG_PANEL_CLASS, "space-y-1")}>
						{layout === "actions" && displayThinkingCount > 0 && (
							<div className="mb-1 flex items-center justify-between px-1.5 text-meta text-subtle">
								<span>{showActionsThinking ? "All steps" : "Actions only"}</span>
								<Button
									type="button"
									aria-expanded={showActionsThinking}
									onClick={() => setShowActionsThinking((prev) => !prev)}
									data-worklog-toggle-thoughts=""
									className="rounded-xs px-1.5 py-0.5 text-meta font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
									variant="ghost"
									size="xs"
								>
									{showActionsThinking ? `Hide thoughts (${displayThinkingCount})` : `Show thoughts (${displayThinkingCount})`}
								</Button>
							</div>
						)}
						<div>
							{buildFlatWorklogItems(block.steps, {
								cwd,
								bundleTools: layout === "grouped" || layout === "actions",
								includeThinking: layout !== "actions" || showActionsThinking,
								liveThinkingStep,
								liveThinkingActive: Boolean(isLive && liveActivity?.thinkingActive),
							}).map((entry) =>
								entry.kind === "thinking" ? (
									<WorklogThinkingRow key={entry.step.id} step={entry.step} isLive={entry.live} defaultExpanded={defaultThinkingExpanded} />
								) : entry.kind === "bundle" ? (
									<WorklogBundleRow key={entry.id} bundle={entry} isLive={isLive} cwd={cwd} />
								) : (
									<WorklogToolRow key={entry.step.id} step={entry.step} isLive={isLive} cwd={cwd} />
								),
							)}
							{liveActivity?.pendingToolsLabel && (
								<div
									className="flex min-h-7 items-center gap-2 rounded-xs px-1.5 text-meta text-subtle"
									data-streaming-toolcall={liveActivity.messageId}
								>
									<span className="inline-flex w-4 shrink-0 items-center justify-center">
										<StatusGlyph mark="working" size={14} />
									</span>
									<span>{liveActivity.pendingToolsLabel}</span>
								</div>
							)}
						</div>
						{(onFork || onNavigateTree) && (
							<div className="mt-1.5 flex items-center justify-end gap-0.5 border-t border-line/60 px-1 pt-1 text-subtle">
								{onFork && (
									<IconButton
										type="button"
										onClick={() => onFork(block.lastEntryId)}
										{...tip("Fork from checkpoint")}
										data-worklog-fork={block.lastEntryId}
										className="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs text-muted transition-colors hover:bg-hover hover:text-ink"
										label="Fork from checkpoint"
									>
										<GitFork {...uiIcon(14)} />
									</IconButton>
								)}
								{onNavigateTree && (
									<IconButton
										type="button"
										onClick={() => onNavigateTree(block.lastEntryId)}
										{...tip("Navigate branch tree")}
										data-worklog-navigate={block.lastEntryId}
										className="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs text-muted transition-colors hover:bg-hover hover:text-ink"
										label="Navigate branch tree"
									>
										<GitBranch {...uiIcon(14)} />
									</IconButton>
								)}
							</div>
						)}
					</div>
				)}
			</CollapsiblePanel>
		</Collapsible>
	);
});

export interface StreamingThinkingBlockProps {
	thinking: string;
	isLive?: boolean;
	durationMs?: number;
	tokens?: number;
	defaultExpanded?: boolean;
	expanded?: boolean;
	onExpandedChange?: (expanded: boolean) => void;
	turnKey?: string;
	onToggleExpanded?: (turnKey: string, expanded: boolean) => void;
}

export const StreamingThinkingBlock = memo(function StreamingThinkingBlock({
	thinking,
	isLive = true,
	durationMs,
	tokens,
	defaultExpanded = false,
	expanded: controlledExpanded,
	onExpandedChange,
	turnKey,
	onToggleExpanded,
}: StreamingThinkingBlockProps) {
	const [open, handleOpenChange] = useControllableOpen(controlledExpanded, defaultExpanded, onExpandedChange, turnKey, onToggleExpanded);
	const preview = truncateLine(thinking, 76);
	const verb = isLive ? "Thinking" : "Thought";

	return (
		<Collapsible
			open={open}
			onOpenChange={handleOpenChange}
			className="space-y-1"
			data-thinking-block=""
			data-thinking-live={isLive ? "true" : "false"}
			data-thinking-expanded={open ? "true" : "false"}
		>
			<CollapsibleTrigger type="button" data-thinking-trigger="" className={SUMMARY_TRIGGER_CLASS}>
				<Chevron open={open} size={14} />
				{isLive && <StatusGlyph mark="working" size={14} />}
				<span className={cn("shrink-0 font-medium tnum transition-colors", isLive ? "text-ink" : "text-muted group-hover/wl:text-ink")}>
					{durationMs !== undefined && durationMs > 0 ? `${verb} ${formatSpan(durationMs)}` : verb}
				</span>
				{!open && isLive && preview && <span className="min-w-0 truncate text-meta text-subtle">{preview}</span>}
				<span className="flex shrink-0 items-center gap-2 text-meta text-subtle tnum">
					{tokens !== undefined && <span className="font-mono">{formatCount(tokens)} tok</span>}
					<span className="opacity-0 transition-opacity duration-100 group-hover/wl:opacity-100 group-focus-visible/wl:opacity-100">
						{open ? "Collapse" : "Expand"}
					</span>
				</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-thinking-body="">
				{open && (
					<div className={WORKLOG_PANEL_CLASS}>
						<ThinkingScrollBody text={thinking} open={open} isLive={isLive} />
					</div>
				)}
			</CollapsiblePanel>
		</Collapsible>
	);
});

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
				className="-mx-2 flex min-h-7 w-[calc(100%+16px)] items-center gap-2.5 rounded-xs px-2 py-1 text-left text-ui text-muted outline-none transition-colors duration-100 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph"
			>
				<Chevron open={open} size={14} />
				<StatusGlyph mark="working" size={14} />
				<span className="shrink-0 font-medium text-ink">Bash</span>
				<span className="min-w-0 flex-1 truncate font-mono text-meta text-muted">{truncateLine(command ?? "bash", 80)}</span>
				<span className="ml-auto shrink-0 text-meta text-subtle">{open ? "Collapse" : "Expand"}</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" data-bash-body="">
				{open && (
					<div className={cn(WORKLOG_PANEL_CLASS, "space-y-2")}>
						{command && <CodeBlock code={command} language="bash" wrap />}
						{stdout && <OutputBlock text={stdout} />}
						{stderr && (
							<pre className="max-h-60 overflow-auto rounded-xs border border-red/25 bg-red-soft p-2 font-mono text-meta whitespace-pre-wrap text-red">
								{stderr}
							</pre>
						)}
					</div>
				)}
			</CollapsiblePanel>
		</Collapsible>
	);
});
