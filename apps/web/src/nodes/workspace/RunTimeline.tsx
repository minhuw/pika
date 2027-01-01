import { AlertCircle, ChevronDown, ChevronRight, GitBranch, GitFork, Users } from "lucide-react";
import { type ReactNode, useContext, useState } from "react";
import { FileTypeIcon } from "../../components/FileTypeIcon";
import { Icon, uiIcon } from "../../components/icons";
import { MarkdownFileOpenerContext } from "../../components/Markdown";
import { Button, cn, IconButton, Pressable } from "../../components/ui";
import { useCopyFeedback } from "../../lib/clipboard";
import { formatCount } from "../../lib/format";
import { asRecord } from "../../session/timeline";
import { formatSpan } from "../../trace/format";
import { tip } from "../chrome/Tooltips";
import type { SessionEntryRecord } from "../contract";
import { StatusGlyph } from "./status";
import { parseSurfaceContextPrefix } from "./surfaceContext";
import {
	type ApprovalResolutionItem,
	type AssistantProseItem,
	type PassthroughEntryItem,
	stripCwdPrefix,
	type TranscriptGroupItem,
	type WorklogBlock,
} from "./WorklogGroup";

export interface RunFileChange {
	readonly path: string;
	readonly displayPath: string;
	readonly basename: string;
	readonly added: number;
	readonly removed: number;
	readonly op: "edit" | "write";
}

/**
 * Purely schema-grounded mechanical facts observed by the harness during one Run
 * (zero bash command/stdout regex heuristics — semantic reporting belongs to the model).
 */
export interface RunReceipt {
	readonly files: readonly RunFileChange[];
	readonly totalAdded: number;
	readonly totalRemoved: number;
	readonly workerCount: number;
	readonly errorCount: number;
	readonly hasDeliverables: boolean;
}

export interface RunDirective {
	readonly id: string;
	readonly text: string;
	readonly timestamp?: string;
	readonly imageCount: number;
	readonly optimistic?: boolean;
}

export interface AgentRun {
	readonly id: string;
	readonly index: number;
	readonly directive?: RunDirective;
	readonly items: readonly TranscriptGroupItem[];
	readonly worklogs: readonly WorklogBlock[];
	readonly assistants: readonly AssistantProseItem[];
	readonly approvals: readonly ApprovalResolutionItem[];
	readonly toolCount: number;
	readonly errorCount: number;
	readonly totalDurationMs: number;
	readonly copyText: string;
	readonly checkpointEntryId?: string;
}

export type RunReceiptPosition = "above" | "below";
export type RunActionVisibility = "subtle" | "hover";
export type RunRailStyle = "spine" | "clean";

function extractStringArg(args: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
	if (!args) return undefined;
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function extractUserText(content: unknown): { text: string; imageCount: number } {
	if (typeof content === "string") return { text: parseSurfaceContextPrefix(content).text, imageCount: 0 };
	if (!Array.isArray(content)) return { text: "", imageCount: 0 };
	const texts: string[] = [];
	let imageCount = 0;
	for (const part of content) {
		const rec = asRecord(part);
		if (!rec) continue;
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			texts.push(rec.text);
		} else if (rec.type === "image") {
			imageCount += 1;
		}
	}
	return { text: parseSurfaceContextPrefix(texts.join("\n").trim()).text, imageCount };
}

/**
 * Derives 100% typed mechanical facts (edited/written files, spawned workers, tool errors)
 * purely from a Run's Worklog tool calls — zero shell string parsing or semantic guessing.
 */
export function extractRunReceipt(worklogs: readonly WorklogBlock[], cwd?: string): RunReceipt {
	const fileMap = new Map<string, RunFileChange>();
	let workerCount = 0;
	let errorCount = 0;

	for (const block of worklogs) {
		for (const step of block.steps) {
			if (step.kind !== "tool") continue;
			if (step.status === "error") {
				errorCount += 1;
				continue;
			}
			const tool = (step.toolName ?? "").toLowerCase();

			if (tool === "edit" || tool === "write") {
				const rawPath = extractStringArg(step.argsObject, "path", "file_path", "filePath");
				if (rawPath) {
					const displayPath = stripCwdPrefix(rawPath, cwd);
					const basename = displayPath.split("/").pop() || displayPath;
					const existing = fileMap.get(displayPath);
					const added = step.diffStats?.added ?? 0;
					const removed = step.diffStats?.removed ?? 0;
					fileMap.set(displayPath, {
						path: rawPath,
						displayPath,
						basename,
						added: (existing?.added ?? 0) + added,
						removed: (existing?.removed ?? 0) + removed,
						op: existing?.op === "write" || tool === "write" ? "write" : "edit",
					});
				}
			} else if (tool === "worker") {
				const action = extractStringArg(step.argsObject, "action");
				if (!action || action === "spawn" || action === "run") workerCount += 1;
			}
		}
	}

	const files = [...fileMap.values()];
	const totalAdded = files.reduce((sum, f) => sum + f.added, 0);
	const totalRemoved = files.reduce((sum, f) => sum + f.removed, 0);
	const hasDeliverables = files.length > 0 || workerCount > 0 || errorCount > 0;

	return {
		files,
		totalAdded,
		totalRemoved,
		workerCount,
		errorCount,
		hasDeliverables,
	};
}

function isUserPassthrough(item: TranscriptGroupItem): item is PassthroughEntryItem & { entry: SessionEntryRecord } {
	if (item.kind !== "entry") return false;
	const rec = asRecord(item.entry);
	if (!rec || rec.oversized === true) return false;
	const msg = asRecord(rec.message);
	return msg?.role === "user";
}

/**
 * Groups flat transcript items (`user` -> `worklog*` -> `approval*` -> `assistant*`) into atomic
 * `AgentRun` blocks so each turn renders with one clear Directive Header, Trace, Receipt, Briefing,
 * and Checkpoint Footer instead of disconnected chat bubbles.
 */
export function groupTranscriptIntoRuns(items: readonly TranscriptGroupItem[]): AgentRun[] {
	const runs: Array<{
		id: string;
		directive?: RunDirective;
		items: TranscriptGroupItem[];
		worklogs: WorklogBlock[];
		assistants: AssistantProseItem[];
		approvals: ApprovalResolutionItem[];
	}> = [];

	const ensureRun = (fallbackId: string) => {
		if (runs.length === 0) {
			runs.push({ id: fallbackId, items: [], worklogs: [], assistants: [], approvals: [] });
		}
		return runs[runs.length - 1]!;
	};

	for (const item of items) {
		if (isUserPassthrough(item)) {
			const msg = asRecord(item.entry.message);
			const { text, imageCount } = extractUserText(msg?.content);
			runs.push({
				id: `run:${item.entry.id}`,
				directive: {
					id: item.entry.id,
					text,
					...(typeof item.entry.timestamp === "string" ? { timestamp: item.entry.timestamp } : {}),
					imageCount,
				},
				items: [],
				worklogs: [],
				assistants: [],
				approvals: [],
			});
			continue;
		}
		const current = ensureRun(`run:${item.id}`);
		current.items.push(item);
		if (item.kind === "worklog") current.worklogs.push(item);
		else if (item.kind === "assistant") current.assistants.push(item);
		else if (item.kind === "approval_resolution") current.approvals.push(item);
	}

	return runs.map((run, idx) => {
		const toolCount = run.worklogs.reduce((sum, w) => sum + (w.toolCount ?? 0), 0);
		const errorCount = run.worklogs.reduce((sum, w) => sum + w.errorCount, 0);
		const totalDurationMs = run.worklogs.reduce((sum, w) => sum + (w.thinkingDurationMs ?? 0) + (w.toolDurationMs ?? 0), 0);
		const copyText = run.assistants
			.map((a) => a.text.trim())
			.filter(Boolean)
			.join("\n\n");
		const lastAssistant = run.assistants[run.assistants.length - 1];
		const lastWorklog = run.worklogs[run.worklogs.length - 1];
		const checkpointEntryId = lastAssistant?.id ?? lastWorklog?.lastEntryId ?? run.directive?.id;

		return {
			id: run.id,
			index: idx + 1,
			...(run.directive ? { directive: run.directive } : {}),
			items: run.items,
			worklogs: run.worklogs,
			assistants: run.assistants,
			approvals: run.approvals,
			toolCount,
			errorCount,
			totalDurationMs,
			copyText,
			...(checkpointEntryId ? { checkpointEntryId } : {}),
		};
	});
}

export interface RunDirectiveHeaderProps {
	runIndex: number;
	text: string;
	timeLabel?: string;
	imageCount?: number;
	isLive?: boolean;
	railStyle?: RunRailStyle;
	onFork?: () => void;
}

/** Left-aligned full-width Graphite Directive header replacing right-aligned IM chat bubbles. */
export function RunDirectiveHeader({
	runIndex,
	text,
	timeLabel,
	imageCount = 0,
	isLive = false,
	railStyle = "spine",
	onFork,
}: RunDirectiveHeaderProps) {
	const [expanded, setExpanded] = useState(false);
	const { copied, copy } = useCopyFeedback();
	const isLong = text.length > 220 || text.split("\n").length > 4;

	return (
		<div
			className={cn(
				"group/directive relative flex items-start gap-2.5 rounded-sm border px-3 py-2 transition-colors",
				isLive ? "border-blue/35 bg-blue/[0.04]" : railStyle === "spine" ? "border-line/80 bg-sidebar/65" : "border-line bg-sidebar/55",
			)}
			data-run-directive={String(runIndex)}
		>
			<span
				className={cn(
					"mt-[3px] inline-flex h-[18px] shrink-0 items-center gap-1 rounded-xs border px-1.5 font-mono text-meta font-medium leading-none tnum",
					isLive ? "border-blue/35 bg-blue/10 text-blue" : "border-line/80 bg-page text-muted",
				)}
			>
				{isLive && <StatusGlyph mark="working" size={14} />}
				<span>#{runIndex}</span>
			</span>

			<div className="min-w-0 flex-1">
				<p
					className={cn(
						"whitespace-pre-wrap break-words font-reading text-read font-medium text-ink",
						isLong && !expanded && "line-clamp-3",
					)}
				>
					{text}
				</p>
				{(isLong || imageCount > 0) && (
					<div className="mt-1 flex items-center gap-2.5 text-meta text-subtle">
						{imageCount > 0 && (
							<span>
								{imageCount} attachment{imageCount > 1 ? "s" : ""}
							</span>
						)}
						{isLong && (
							<Button
								type="button"
								aria-expanded={expanded}
								onClick={() => setExpanded((v) => !v)}
								className="cursor-pointer font-medium text-muted hover:text-ink"
								variant="ghost"
								size="xs"
							>
								{expanded ? "Show less" : "Show full directive"}
							</Button>
						)}
					</div>
				)}
			</div>

			<div className="mt-0.5 flex shrink-0 items-center gap-1">
				{timeLabel && <span className="font-mono text-meta text-subtle tnum">{timeLabel}</span>}
				<div className="flex items-center gap-0.5 opacity-0 transition-opacity duration-100 group-hover/directive:opacity-100 focus-within:opacity-100">
					<IconButton
						type="button"
						onClick={() => void copy(text)}
						{...tip(copied ? "Copied" : "Copy directive")}
						className={cn(
							"inline-flex size-5 cursor-pointer items-center justify-center rounded-xs transition-colors hover:bg-hover",
							copied ? "text-green" : "text-subtle hover:text-ink",
						)}
						label="Copy directive"
					>
						<Icon name={copied ? "check" : "copy"} {...uiIcon(14)} />
					</IconButton>
					{onFork && (
						<IconButton
							type="button"
							onClick={onFork}
							{...tip("Fork from directive")}
							className="inline-flex size-5 cursor-pointer items-center justify-center rounded-xs text-subtle transition-colors hover:bg-hover hover:text-ink"
							label="Fork from directive"
						>
							<GitFork {...uiIcon(14)} />
						</IconButton>
					)}
				</div>
			</div>
		</div>
	);
}

export interface RunReceiptBarProps {
	receipt: RunReceipt;
	onOpenFile?: (path: string) => void;
	/** In a docked conversation, which keeps its own smaller look. */
	compact?: boolean;
}

/** Single-row schema-grounded fact strip: edited files, spawned workers, and factual tool errors only. */
export function RunReceiptBar({ receipt, onOpenFile }: RunReceiptBarProps) {
	const [showAllFiles, setShowAllFiles] = useState(false);
	const openMarkdownFile = useContext(MarkdownFileOpenerContext);

	const small = "text-meta";
	const sign = uiIcon(14);

	if (!receipt.hasDeliverables) return null;

	const handleOpenFile = (path: string) => {
		if (onOpenFile) onOpenFile(path);
		else openMarkdownFile?.({ path, isDir: false });
	};
	const canOpenFile = Boolean(onOpenFile || openMarkdownFile);

	const visibleFiles = showAllFiles ? receipt.files : receipt.files.slice(0, 3);
	const hiddenFileCount = Math.max(0, receipt.files.length - visibleFiles.length);

	return (
		<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 py-1.5 text-meta" data-run-receipt="">
			{receipt.files.length > 0 && (
				<div className="flex flex-wrap items-center gap-1.5">
					{/* One file: its own chip already carries the path and its delta, so no count prefix and no repeated total. */}
					{receipt.files.length > 1 && (
						<span className={cn("inline-flex items-center gap-1 font-sans font-medium text-muted tnum", small)}>
							<span>{formatCount(receipt.files.length)} files</span>
							{(receipt.totalAdded > 0 || receipt.totalRemoved > 0) && (
								<span className={cn("inline-flex items-center gap-1 font-mono", small)}>
									{receipt.totalAdded > 0 && <span className="text-green">+{receipt.totalAdded}</span>}
									{receipt.totalRemoved > 0 && <span className="text-red">−{receipt.totalRemoved}</span>}
								</span>
							)}
						</span>
					)}
					{visibleFiles.map((file) => (
						<Pressable
							key={file.displayPath}
							type="button"
							disabled={!canOpenFile}
							onClick={() => handleOpenFile(file.path)}
							title={file.displayPath}
							data-receipt-file={file.displayPath}
							className={cn(
								"inline-flex max-w-[180px] items-center gap-1 rounded-xs px-1.5 font-sans text-ink transition-colors",
								small,
								"h-6",
								canOpenFile ? "cursor-pointer hover:border-line-strong hover:bg-hover/60" : "cursor-default",
							)}
						>
							<FileTypeIcon path={file.displayPath} size={14} />
							<span className="truncate">{file.basename}</span>
							{(file.added > 0 || file.removed > 0) && (
								<span className={cn("shrink-0 text-subtle tnum", small)}>
									{file.added > 0 ? `+${file.added}` : ""}
									{file.removed > 0 ? ` −${file.removed}` : ""}
								</span>
							)}
						</Pressable>
					))}
					{hiddenFileCount > 0 && (
						<Pressable
							type="button"
							aria-expanded={false}
							onClick={() => setShowAllFiles(true)}
							className={cn(
								"inline-flex cursor-pointer items-center rounded-xs bg-code px-1.5 font-mono text-muted transition-colors hover:bg-hover hover:text-ink",
								small,
								"h-6",
							)}
						>
							+{hiddenFileCount}
						</Pressable>
					)}
				</div>
			)}

			{(receipt.workerCount > 0 || receipt.errorCount > 0) && (
				<div className="flex shrink-0 items-center gap-2">
					{receipt.workerCount > 0 && (
						<span className={cn("inline-flex items-center gap-1 font-sans text-muted tnum", small)} data-receipt-workers="">
							<Users {...sign} className="text-subtle" />
							<span>
								{receipt.workerCount} {receipt.workerCount === 1 ? "worker" : "workers"}
							</span>
						</span>
					)}
					{receipt.errorCount > 0 && (
						<span className={cn("inline-flex items-center gap-1 font-sans font-medium text-red tnum", small)} data-receipt-errors="">
							<AlertCircle {...sign} />
							<span>{receipt.errorCount} failed</span>
						</span>
					)}
				</div>
			)}
		</div>
	);
}

export interface RunCheckpointFooterProps {
	entryId: string;
	runIndex: number;
	durationMs?: number;
	toolCount?: number;
	errorCount?: number;
	branchCount?: number;
	copyText?: string;
	connected?: boolean;
	actionVisibility?: RunActionVisibility;
	railStyle?: RunRailStyle;
	onFork?: (entryId: string) => void;
	onNavigateTree?: (entryId: string) => void;
}

/** Grounded Checkpoint footer anchoring iconized Copy / Fork / Branch actions tightly to their Run. */
export function RunCheckpointFooter({
	entryId,
	runIndex,
	durationMs = 0,
	toolCount = 0,
	errorCount = 0,
	branchCount = 1,
	copyText,
	connected = true,
	actionVisibility = "subtle",
	railStyle = "spine",
	onFork,
	onNavigateTree,
}: RunCheckpointFooterProps) {
	const { copied, copy } = useCopyFeedback();

	const metaParts: string[] = [];
	if (durationMs > 0) metaParts.push(formatSpan(durationMs));
	if (toolCount > 0) metaParts.push(`${formatCount(toolCount)} ${toolCount === 1 ? "tool" : "tools"}`);
	if (errorCount > 0) metaParts.push(`${errorCount} err`);

	return (
		<div
			className={cn("flex min-h-7 items-center justify-between gap-2 pt-1.5", railStyle === "clean" && "border-t border-line/65")}
			data-run-checkpoint={entryId}
		>
			<div className="flex min-w-0 items-center gap-2 font-mono text-meta text-subtle tnum">
				<span className="inline-flex items-center gap-1.5">
					<span className="size-1.5 rounded-full bg-line-strong" aria-hidden="true" />
					<span>Run #{runIndex}</span>
				</span>
				{metaParts.length > 0 && (
					<>
						<span className="text-line-strong">·</span>
						<span className={cn(errorCount > 0 && "text-muted")}>{metaParts.join(" · ")}</span>
					</>
				)}
				{branchCount > 1 && onNavigateTree && (
					<Pressable
						type="button"
						disabled={!connected}
						onClick={() => onNavigateTree(entryId)}
						{...tip("Switch or inspect session branches")}
						data-run-branch-badge=""
						className="inline-flex h-[18px] cursor-pointer items-center gap-1 rounded-xs bg-code px-1.5 font-sans text-meta font-medium text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45"
					>
						<GitBranch {...uiIcon(14)} />
						<span>{branchCount} branches</span>
					</Pressable>
				)}
			</div>

			<div
				className={cn(
					"flex shrink-0 items-center gap-0.5 transition-opacity duration-150",
					actionVisibility === "subtle"
						? "opacity-45 group-hover/run:opacity-100 focus-within:opacity-100"
						: "opacity-0 group-hover/run:opacity-100 focus-within:opacity-100",
				)}
				data-run-checkpoint-actions=""
			>
				{copyText && (
					<IconButton
						type="button"
						onClick={() => void copy(copyText)}
						{...tip(copied ? "Copied" : "Copy response")}
						data-entry-copy={entryId}
						className={cn(
							"inline-flex size-6 cursor-pointer items-center justify-center rounded-xs transition-colors hover:bg-hover",
							copied ? "text-green" : "text-muted hover:text-ink",
						)}
						label={copied ? "Copied briefing" : "Copy briefing"}
					>
						<Icon name={copied ? "check" : "copy"} {...uiIcon(14)} />
					</IconButton>
				)}
				{onFork && (
					<IconButton
						type="button"
						disabled={!connected}
						onClick={() => onFork(entryId)}
						{...tip("Fork from checkpoint")}
						data-entry-fork={entryId}
						className="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-35"
						label="Fork from checkpoint"
					>
						<GitFork {...uiIcon(14)} />
					</IconButton>
				)}
				{onNavigateTree && (
					<IconButton
						type="button"
						disabled={!connected}
						onClick={() => onNavigateTree(entryId)}
						{...tip("Navigate branch tree")}
						data-entry-navigate={entryId}
						className="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-35"
						label="Navigate branch tree"
					>
						<GitBranch {...uiIcon(14)} />
					</IconButton>
				)}
			</div>
		</div>
	);
}

export interface RunSectionProps {
	runIndex: number;
	directive?: ReactNode;
	trace?: ReactNode;
	receipt?: ReactNode;
	briefing?: ReactNode;
	decisions?: ReactNode;
	footer?: ReactNode;
	receiptPosition?: RunReceiptPosition;
	railStyle?: RunRailStyle;
	isLive?: boolean;
}

/** Composes one atomic AgentRun chapter with configurable spine vs clean layout and receipt placement. */
export function RunSection({
	runIndex,
	directive,
	trace,
	receipt,
	briefing,
	decisions,
	footer,
	receiptPosition = "above",
	railStyle = "spine",
	isLive = false,
}: RunSectionProps) {
	return (
		<article className="group/run flex flex-col gap-2" data-agent-run={String(runIndex)}>
			{directive}
			<div
				className={cn(
					"flex flex-col gap-2.5",
					railStyle === "spine" ? cn("ml-[11px] border-l pl-4", isLive ? "border-blue/40" : "border-line/75") : "px-0.5",
				)}
			>
				{trace}
				{receiptPosition === "above" && receipt}
				{briefing}
				{receiptPosition === "below" && receipt}
				{decisions}
				{footer}
			</div>
		</article>
	);
}

export function RunBranchIndicator({ expanded, label }: { expanded: boolean; label: string }) {
	return (
		<span className="inline-flex items-center gap-1 text-meta text-subtle">
			{expanded ? <ChevronDown {...uiIcon(14)} /> : <ChevronRight {...uiIcon(14)} />}
			<span>{label}</span>
		</span>
	);
}
