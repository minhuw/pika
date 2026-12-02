import { useEffect, useRef, useState } from "react";
import { cx } from "../../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui-shadcn/collapsible";
import { sanitize, type AgentAttachEntry, type AgentImage, type OversizedSessionEntryStub, type SessionEntryRecord } from "../contract";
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
	argsText?: string;
	resultText?: string;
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

export type TranscriptGroupItem = WorklogBlock | AssistantProseItem | PassthroughEntryItem;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isOversizedStub(entry: AgentAttachEntry): entry is OversizedSessionEntryStub {
	return "oversized" in entry && entry.oversized === true;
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
		lower === "find_in_files"
	) {
		const desc = pattern ? (path ? `${pattern} in ${path}` : pattern) : (path ?? "");
		return { verb: "Searched", summary: truncateLine(desc) };
	}

	if (lower === "find" || lower === "glob" || lower === "ls" || lower === "list_dir" || lower === "find_by_name") {
		return { verb: "Found", summary: truncateLine(pattern ?? path ?? "") };
	}

	if (lower === "web_search" || lower === "search_web") {
		return { verb: "Searched web", summary: truncateLine(pattern ?? url ?? "") };
	}

	if (lower === "fetch" || lower === "web_fetch" || lower === "read_url") {
		return { verb: "Fetched", summary: truncateLine(url ?? "") };
	}

	if (lower === "agent_browser" || lower === "browser") {
		const action = args ? firstStringField(args, ["action", "command", "url", "selector"]) : undefined;
		return { verb: "Browser", summary: truncateLine(action ?? "") };
	}

	if (lower === "subagent" || lower === "invoke_subagent" || lower === "delegate") {
		const task = args ? firstStringField(args, ["task", "prompt", "name", "agent", "role"]) : undefined;
		return { verb: "Delegated", summary: truncateLine(task ?? "") };
	}

	const fallback =
		path ??
		command ??
		pattern ??
		url ??
		(args ? firstStringField(args, ["name", "id", "title", "message", "label"]) : undefined) ??
		(typeof rawArgs === "string" ? sanitize(rawArgs) : "");
	return { verb: name, summary: truncateLine(fallback) };
}

interface ExtractedAssistantContent {
	text: string;
	thinkingBlocks: string[];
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
	const thinkingBlocks: string[] = [];
	const images: AgentImage[] = [];
	const toolCalls: Array<{ id: string; name: string; args?: unknown }> = [];

	for (const block of content) {
		const item = asRecord(block);
		if (!item) continue;
		if (item.type === "text" && typeof item.text === "string") {
			textParts.push(item.text);
		} else if (item.type === "thinking" && typeof item.thinking === "string") {
			const trimmed = item.thinking.trim();
			if (trimmed) thinkingBlocks.push(trimmed);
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

function extractToolResultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const item = asRecord(block);
		if (!item) continue;
		if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n");
}

function finalizeWorklog(draft: { steps: WorklogStep[]; entryIds: string[] }): WorklogBlock {
	let errorCount = 0;
	let hasPending = false;
	for (const step of draft.steps) {
		if (step.status === "error") errorCount += 1;
		else if (step.status === "running") hasPending = true;
	}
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

	const ensureWorklog = (): { steps: WorklogStep[]; entryIds: string[] } => {
		if (!openWorklog) openWorklog = { steps: [], entryIds: [] };
		return openWorklog;
	};

	const recordEntryId = (wl: { entryIds: string[] }, id: string) => {
		if (wl.entryIds[wl.entryIds.length - 1] !== id) wl.entryIds.push(id);
	};

	const flushWorklog = () => {
		if (!openWorklog || openWorklog.steps.length === 0) {
			openWorklog = null;
			return;
		}
		items.push(finalizeWorklog(openWorklog));
		openWorklog = null;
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

			// Fold thinking blocks into the active turn's worklog before any final prose answer.
			if (thinkingBlocks.length > 0) {
				const wl = ensureWorklog();
				recordEntryId(wl, rec.id);
				thinkingBlocks.forEach((thinkingText, idx) => {
					wl.steps.push({
						id: `${rec.id}:thinking:${idx}`,
						kind: "thinking",
						entryId: rec.id,
						verb: "Thought",
						summary: truncateLine(thinkingText) || "Reasoning",
						thinkingText,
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
					const argsText = formatArgsText(tc.args);
					wl.steps.push({
						id: `${rec.id}:tool:${tc.id || idx}`,
						kind: "tool",
						entryId: rec.id,
						toolCallId: tc.id,
						toolName: tc.name,
						verb,
						summary,
						...(argsText ? { argsText } : {}),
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
			const resultText = extractToolResultText(msg?.content);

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

function ChevronGlyph({ open, size = 11 }: { open: boolean; size?: number }) {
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
			className={cx("shrink-0 text-subtle transition-transform duration-100", open && "rotate-90")}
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

function WorklogStepRow({ step, isLive }: { step: WorklogStep; isLive: boolean }) {
	const [open, setOpen] = useState(false);
	const hasDetail = Boolean(step.thinkingText || step.argsText || step.resultText);
	const mark = stepPaneMark(step, isLive);

	if (!hasDetail) {
		return (
			<div
				className="flex min-h-[24px] items-center gap-2 rounded-[4px] px-2 py-0.5 text-[12px]"
				data-worklog-step={step.id}
				data-step-kind={step.kind}
				data-step-status={step.status}
			>
				<StatusGlyph mark={mark} size={11} />
				<span className="shrink-0 font-medium text-ink">{step.verb}</span>
				{step.summary && (
					<span className={cx("min-w-0 flex-1 truncate text-[11.5px] text-muted", step.kind === "tool" && "font-mono")}>
						{step.summary}
					</span>
				)}
			</div>
		);
	}

	return (
		<Collapsible open={open} onOpenChange={setOpen} data-worklog-step={step.id} data-step-kind={step.kind} data-step-status={step.status}>
			<CollapsibleTrigger
				type="button"
				data-worklog-step-trigger={step.id}
				className="flex min-h-[24px] w-full items-center gap-2 rounded-[4px] px-2 py-0.5 text-left text-[12px] outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
			>
				<StatusGlyph mark={mark} size={11} />
				<span className="shrink-0 font-medium text-ink">{step.verb}</span>
				{step.summary && (
					<span className={cx("min-w-0 flex-1 truncate text-[11.5px] text-muted", step.kind === "tool" && "font-mono")}>
						{step.summary}
					</span>
				)}
				<ChevronGlyph open={open} size={9} />
			</CollapsibleTrigger>
			<CollapsiblePanel className="mt-1 mb-1.5 ml-5 space-y-1.5" data-worklog-step-detail={step.id}>
				{step.thinkingText && (
					<pre className="max-h-60 overflow-auto rounded-[4px] border border-line bg-page p-2 font-mono text-[11.5px] whitespace-pre-wrap text-muted select-text">
						{step.thinkingText}
					</pre>
				)}
				{step.argsText && (
					<div>
						<div className="mb-0.5 text-[11px] font-medium text-subtle">Arguments</div>
						<pre className="max-h-48 overflow-auto rounded-[4px] border border-line bg-page p-2 font-mono text-[11.5px] whitespace-pre-wrap text-muted select-text">
							{step.argsText}
						</pre>
					</div>
				)}
				{step.resultText && (
					<div>
						<div className={cx("mb-0.5 text-[11px] font-medium", step.status === "error" ? "text-red" : "text-subtle")}>
							{step.status === "error" ? "Error output" : "Output"}
						</div>
						<pre className="max-h-64 overflow-auto rounded-[4px] border border-line bg-page p-2 font-mono text-[11.5px] whitespace-pre-wrap text-muted select-text">
							{step.resultText}
						</pre>
					</div>
				)}
			</CollapsiblePanel>
		</Collapsible>
	);
}

export interface WorklogGroupViewProps {
	block: WorklogBlock;
	/** True while the worklog belongs to the active streaming/running turn. */
	isLive?: boolean;
	defaultExpanded?: boolean;
	onFork?: (entryId: string) => void;
	onNavigateTree?: (targetId: string) => void;
	className?: string;
}

/**
 * Collapsible turn worklog drawer (`DESIGN.workspace.md`):
 * - Expanded while `isLive === true` (`Working · N steps` with stepped working glyph).
 * - Auto-collapses once settled (`isLive === false`) into a single hairline-free clickable summary
 *   (`Worked · N steps >`, or `Worked · N steps · 1 error >` with failed status glyph).
 * - Zero colored `<Pill>` badges; status colors appear strictly on status glyphs and error count text.
 */
export function WorklogGroupView({ block, isLive = false, defaultExpanded, onFork, onNavigateTree, className }: WorklogGroupViewProps) {
	const [expanded, setExpanded] = useState<boolean>(() => defaultExpanded ?? isLive);
	const prevIsLiveRef = useRef(isLive);

	useEffect(() => {
		if (prevIsLiveRef.current && !isLive) {
			setExpanded(false);
		} else if (!prevIsLiveRef.current && isLive) {
			setExpanded(true);
		}
		prevIsLiveRef.current = isLive;
	}, [isLive]);

	const stepCount = block.steps.length;
	const stepWord = stepCount === 1 ? "step" : "steps";
	const errorWord = block.errorCount === 1 ? "1 error" : `${block.errorCount} errors`;
	const latestStep = block.steps[block.steps.length - 1];

	return (
		<Collapsible
			open={expanded}
			onOpenChange={setExpanded}
			className={cx("rounded-[6px] border border-line bg-sidebar/45 text-ink", className)}
			data-worklog-group=""
			data-worklog-id={block.id}
			data-worklog-live={isLive ? "true" : "false"}
			data-worklog-expanded={expanded ? "true" : "false"}
		>
			<CollapsibleTrigger
				type="button"
				data-worklog-summary=""
				className="flex min-h-[30px] w-full items-center gap-2 rounded-[6px] px-2.5 py-1 text-left text-[12px] text-muted outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
			>
				{isLive ? <StatusGlyph mark="working" size={12} /> : block.errorCount > 0 ? <StatusGlyph mark="error" size={12} /> : null}

				<span className="font-medium text-ink tnum">
					{isLive ? `Working · ${stepCount} ${stepWord}` : `Worked · ${stepCount} ${stepWord}`}
				</span>

				{block.errorCount > 0 && (
					<>
						<span className="text-subtle" aria-hidden="true">
							·
						</span>
						<span className="font-medium text-red tnum" data-worklog-errors="">
							{errorWord}
						</span>
					</>
				)}

				{isLive && !expanded && latestStep && (
					<span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-subtle">
						{latestStep.verb}
						{latestStep.summary ? ` ${latestStep.summary}` : ""}
					</span>
				)}

				<span className="ml-auto flex items-center">
					<ChevronGlyph open={expanded} size={10} />
				</span>
			</CollapsibleTrigger>

			<CollapsiblePanel className="border-t border-line px-1.5 py-1.5" data-worklog-steps="">
				<div className="space-y-0.5">
					{block.steps.map((step) => (
						<WorklogStepRow key={step.id} step={step} isLive={isLive} />
					))}
				</div>
				{(onFork || onNavigateTree) && (
					<div className="mt-1.5 flex items-center gap-3 border-t border-line/70 px-2 pt-1.5 text-[11px] text-subtle">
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
			</CollapsiblePanel>
		</Collapsible>
	);
}
