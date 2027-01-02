import { Bot, Check, ChevronRight, FileText, MessageSquare, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { cn, Pressable } from "../../components/ui";
import { Button } from "../../components/ui/button";
import { StatusLabel } from "../../components/ui/status";
import { tip } from "../chrome/Tooltips";
import type { NodeView } from "../client";
import { type AttentionItem, type AttentionItemKind, type AttentionResolveRequest, sanitize } from "../contract";
import { isLostApprovalState, type LostAttentionItem, lostApprovalStateLabel } from "../useAttention";
import { AttentionQuestion } from "./AttentionQuestion";
import { shortAgo } from "./inbox";

export interface AttentionActionCallbacks {
	onResolve?: (itemId: string, req: AttentionResolveRequest) => unknown;
	onForget?: (itemId: string) => void;
	onAck?: (attentionSeq: number) => unknown;
	onOpenDocument?: (docId: string) => void;
	onOpenBot?: (botId: string) => void;
	onOpenConversation?: (convId: string) => void;
	onOpenAgent?: (nodeId: string, agentId: string) => void;
	nodes?: readonly NodeView[];
}

const KIND_LABELS: Record<AttentionItemKind, string> = {
	host_approval: "Approval",
	bot_question: "Question",
	bot_need: "Bot request",
	bot_memory_proposal: "Memory proposal",
	isolated_quota_full: "Quota reached",
	bot_paused: "Bot paused",
	bot_failure: "Bot failure",
	node_offline: "Machine offline",
	doc_proposal: "Document proposal",
	doc_mention: "Document mention",
	agent_question: "Question from agent",
};

const FAILURE_KINDS: ReadonlySet<AttentionItemKind> = new Set(["bot_failure", "node_offline"]);

/** Known raw machine identifiers shown to the owner become plain human wording. */
const HUMANIZE_TOOL_LABELS: Readonly<Record<string, string>> = {
	git_push: "Git push",
	git_pull: "Git pull",
	file_write: "Write file",
	file_read: "Read file",
	file_delete: "Delete file",
	shell_exec: "Run command",
	bash: "Run command",
	exec: "Run command",
	deploy: "Deploy",
};

/**
 * Turns a raw snake_case tool/status identifier into plain human wording for visible copy.
 * Already-human text (spaces) and known display names pass through unchanged; unknown
 * snake_case identifiers are spaced and capitalized rather than shown verbatim.
 */
export function humanizeAttentionCopy(raw: string): string {
	const clean = sanitize(raw).trim();
	if (!clean) return clean;
	const known = HUMANIZE_TOOL_LABELS[clean];
	if (known) return known;
	if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(clean)) {
		const words = clean.split("_").filter(Boolean);
		return words.map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(" ");
	}
	return clean;
}

function metaString(metadata: Record<string, unknown> | null | undefined, key: string): string | undefined {
	const raw = metadata?.[key];
	if (typeof raw !== "string") return undefined;
	const clean = sanitize(raw).trim();
	return clean || undefined;
}

export function attentionKindLabel(kind: AttentionItemKind, metadata?: Record<string, unknown> | null): string {
	if (kind === "isolated_quota_full" && metaString(metadata, "sourceKind") === "conversation_storage") return "Storage full";
	return KIND_LABELS[kind] ?? "Needs you";
}

/** Concise 1-line title for an `AttentionItem`. */
export function attentionItemLabel(item: AttentionItem): string {
	if (item.item && (item.kind === "bot_question" || item.kind === "agent_question")) {
		const itemTitle = sanitize(item.item.title).replace(/\s+/g, " ").trim();
		return itemTitle ? `#${item.item.no} ${itemTitle}` : `Item #${item.item.no}`;
	}
	if (item.kind === "bot_memory_proposal") {
		const metaTitle = metaString(item.metadata, "title");
		if (metaTitle) return metaTitle;
	}
	const title = sanitize(item.title).trim();
	if (title) return title;
	const summary = sanitize(item.targetSummary).trim();
	if (summary) return summary;
	const tool = sanitize(item.toolName).trim();
	if (tool) return humanizeAttentionCopy(tool);
	return attentionKindLabel(item.kind, item.metadata);
}

/** Multi-line tooltip text for compact sidebar attention rows. */
export function attentionItemTip(item: AttentionItem): string {
	const title = attentionItemLabel(item);
	const kindLabel = attentionKindLabel(item.kind, item.metadata);
	const tool = item.kind === "bot_question" || item.kind === "agent_question" ? "" : sanitize(item.toolName).trim();
	const summary = sanitize(item.targetSummary).trim();
	const body = sanitize(item.body).trim();
	const lines: string[] = [title, kindLabel];
	if (tool && tool !== title) lines.push(tool);
	if (summary && summary !== title) lines.push(summary);
	if (body && body !== title && body !== summary) {
		lines.push(body.length > 180 ? `${body.slice(0, 179)}…` : body);
	}
	return lines.join("\n");
}

/** Matches an `AttentionItem` against a sidebar search filter query. */
export function attentionMatchesFilter(item: AttentionItem, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	const fields = [
		attentionItemLabel(item),
		attentionKindLabel(item.kind, item.metadata),
		item.kind,
		sanitize(item.title),
		sanitize(item.body),
		sanitize(item.targetSummary),
		sanitize(item.toolName),
		metaString(item.metadata, "hook") ?? "",
	];
	return fields.some((field) => field.toLowerCase().includes(needle));
}

function AttentionDot({
	kind,
	metadata,
	lostApprovalLabel,
}: {
	kind: AttentionItemKind;
	metadata?: Record<string, unknown> | null;
	lostApprovalLabel?: string | undefined;
}) {
	const tone = lostApprovalLabel || FAILURE_KINDS.has(kind) ? "bg-red-glyph" : "bg-yellow-glyph";
	return (
		<span
			className="inline-flex size-3 shrink-0 items-center justify-center"
			role="img"
			aria-label={lostApprovalLabel ?? attentionKindLabel(kind, metadata)}
			data-attention-dot={kind}
		>
			<span className={cn("block size-[6px] rounded-full", tone)} />
		</span>
	);
}

interface AttentionItemBodyProps extends AttentionActionCallbacks {
	item: AttentionItem;
	lost?: LostAttentionItem | undefined;
	compact?: boolean;
}

function AttentionItemBody({
	item,
	lost,
	compact = false,
	onResolve,
	onForget,
	onAck,
	onOpenDocument,
	onOpenBot,
	onOpenConversation,
	onOpenAgent,
	nodes,
}: AttentionItemBodyProps) {
	const [busyAction, setBusyAction] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [acked, setAcked] = useState(false);

	const busy = busyAction !== null;
	const title = attentionItemLabel(item);
	const rawTool = sanitize(item.toolName).trim();
	const toolName = rawTool ? humanizeAttentionCopy(rawTool) : undefined;
	const targetSummary = sanitize(item.targetSummary).trim() || undefined;
	const bodyText = sanitize(item.body).trim() || undefined;
	const reasonText = metaString(item.metadata, "reason");
	const convId = item.convId || (item.kind === "bot_failure" ? metaString(item.metadata, "conversationId") : undefined);

	const runAction = async (actionKey: string, fn: () => unknown) => {
		if (busy) return;
		setBusyAction(actionKey);
		setActionError(null);
		try {
			await fn();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setBusyAction(null);
		}
	};

	const btnClass = compact ? "h-6 px-2 text-meta" : undefined;

	const renderDetail = () => {
		if (item.kind === "bot_memory_proposal") {
			const noteTitle = metaString(item.metadata, "title") ?? title;
			const noteHook = metaString(item.metadata, "hook");
			const noteCategory = metaString(item.metadata, "category");
			const noteBody = metaString(item.metadata, "body") ?? bodyText ?? targetSummary;
			return (
				<div className="space-y-1" data-attention-memory-preview={item.itemId}>
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="text-ui font-medium text-ink">{noteTitle}</span>
						{noteCategory && (
							<span className="rounded-xs bg-soft px-1.5 py-px text-meta text-muted">{humanizeAttentionCopy(noteCategory)}</span>
						)}
					</div>
					{noteHook && (
						<p className="text-meta text-muted" data-attention-memory-hook={item.itemId}>
							{noteHook}
						</p>
					)}
					{noteBody && (
						<p className="whitespace-pre-wrap text-talk text-ink" data-attention-memory-body={item.itemId}>
							{noteBody}
						</p>
					)}
				</div>
			);
		}

		const showSummary = Boolean(targetSummary && targetSummary !== title);
		const showBody = Boolean(bodyText && bodyText !== title && bodyText !== targetSummary);
		const showReason = Boolean(reasonText && reasonText !== title && reasonText !== targetSummary && reasonText !== bodyText);

		if (!toolName && !showSummary && !showBody && !showReason) return null;

		return (
			<div className="space-y-1">
				{toolName && (
					<div className="flex flex-wrap items-center gap-1.5">
						<code className="rounded-xs bg-code px-1.5 py-px font-mono text-meta leading-none text-ink" data-attention-tool={item.itemId}>
							{toolName}
						</code>
						{showSummary && <span className="text-meta text-muted">{targetSummary}</span>}
					</div>
				)}
				{!toolName && showSummary && <p className="text-talk text-muted">{targetSummary}</p>}
				{showBody && <p className="whitespace-pre-wrap text-talk text-muted">{bodyText}</p>}
				{showReason && <p className="text-meta text-muted">{reasonText}</p>}
			</div>
		);
	};

	const renderControls = () => {
		if (item.kind === "host_approval") {
			if (lost) {
				return (
					<div className="w-full space-y-1.5" data-attention-lost-approval={item.itemId}>
						<StatusLabel tone="red">{lostApprovalStateLabel(item.state)}</StatusLabel>
						{lost.message && (
							<p role="alert" className="text-meta text-red [overflow-wrap:anywhere]" data-attention-lost-message={item.itemId}>
								{lost.message}
							</p>
						)}
						<div>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className={btnClass}
								data-attention-action="dismiss"
								onClick={() => onForget?.(item.itemId)}
							>
								Dismiss
							</Button>
						</div>
					</div>
				);
			}
			return (
				<div className="flex flex-wrap items-center gap-1.5">
					{onResolve && (
						<>
							<Button
								type="button"
								variant="default"
								size="sm"
								className={btnClass}
								disabled={busy}
								aria-busy={busyAction === "approve"}
								data-attention-action="approve"
								onClick={() => void runAction("approve", () => onResolve(item.itemId, { action: "approve" }))}
							>
								<Check {...uiIcon(14)} />
								Approve
							</Button>
							<Button
								type="button"
								variant="secondary"
								size="sm"
								className={cn(btnClass, "text-red")}
								disabled={busy}
								aria-busy={busyAction === "deny"}
								data-attention-action="deny"
								onClick={() => void runAction("deny", () => onResolve(item.itemId, { action: "deny" }))}
							>
								<X {...uiIcon(14)} />
								Deny
							</Button>
						</>
					)}
				</div>
			);
		}

		if (item.kind === "bot_question" || item.kind === "agent_question") {
			return (
				<AttentionQuestion
					item={item}
					from="needs_you"
					lost={Boolean(lost)}
					onResolve={onResolve}
					onForget={onForget}
					onOpenAgent={onOpenAgent}
					nodes={nodes}
					compact={compact}
					className="w-full"
				/>
			);
		}

		if (item.kind === "bot_memory_proposal") {
			return (
				<div className="flex flex-wrap items-center gap-1.5">
					{onResolve && (
						<>
							<Button
								type="button"
								variant="default"
								size="sm"
								className={btnClass}
								disabled={busy}
								aria-busy={busyAction === "approve"}
								data-attention-action="approve"
								onClick={() => void runAction("approve", () => onResolve(item.itemId, { action: "approve" }))}
							>
								<Check {...uiIcon(14)} />
								Accept into memory
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className={btnClass}
								disabled={busy}
								aria-busy={busyAction === "dismiss"}
								data-attention-action="dismiss"
								onClick={() => void runAction("dismiss", () => onResolve(item.itemId, { action: "dismiss" }))}
							>
								Dismiss
							</Button>
						</>
					)}
				</div>
			);
		}

		if (item.kind === "doc_proposal" || item.kind === "doc_mention") {
			return (
				<div className="flex flex-wrap items-center gap-1.5">
					{item.docId && onOpenDocument && (
						<Button
							type="button"
							variant={item.kind === "doc_proposal" ? "default" : "secondary"}
							size="sm"
							className={btnClass}
							disabled={busy}
							data-attention-action="open-document"
							onClick={() => onOpenDocument(item.docId!)}
						>
							<FileText {...uiIcon(14)} />
							{item.kind === "doc_proposal" ? "Review" : "Open document"}
						</Button>
					)}
					{onResolve && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className={btnClass}
							disabled={busy}
							aria-busy={busyAction === "dismiss"}
							data-attention-action="dismiss"
							onClick={() => void runAction("dismiss", () => onResolve(item.itemId, { action: "dismiss" }))}
						>
							Dismiss
						</Button>
					)}
				</div>
			);
		}

		// bot_paused, bot_failure, node_offline, isolated_quota_full, bot_need
		return (
			<div className="flex flex-wrap items-center gap-1.5">
				{onAck && (
					<Button
						type="button"
						variant="default"
						size="sm"
						className={btnClass}
						disabled={busy}
						aria-busy={busyAction === "ack"}
						data-attention-action="ack"
						onClick={() =>
							void runAction("ack", async () => {
								await onAck(item.attentionSeq);
								setAcked(true);
							})
						}
					>
						<Check {...uiIcon(14)} />
						{acked ? "Acked" : "Ack"}
					</Button>
				)}
				{onResolve && (
					<>
						<Button
							type="button"
							variant={onAck ? "ghost" : "default"}
							size="sm"
							className={btnClass}
							disabled={busy}
							aria-busy={busyAction === "resolve"}
							data-attention-action="resolve"
							onClick={() => void runAction("resolve", () => onResolve(item.itemId, { action: "resolve" }))}
						>
							Resolve
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className={btnClass}
							disabled={busy}
							aria-busy={busyAction === "dismiss"}
							data-attention-action="dismiss"
							onClick={() => void runAction("dismiss", () => onResolve(item.itemId, { action: "dismiss" }))}
						>
							Dismiss
						</Button>
					</>
				)}
			</div>
		);
	};

	const hasBotJump = Boolean(item.botId && onOpenBot);
	const hasConvJump = Boolean(convId && onOpenConversation);
	const hasDocJump = Boolean(item.docId && onOpenDocument && item.kind !== "doc_proposal" && item.kind !== "doc_mention");

	return (
		<div className="space-y-2" data-attention-body={item.itemId}>
			{item.kind !== "bot_question" && item.kind !== "agent_question" && renderDetail()}
			<div className="flex flex-wrap items-center justify-between gap-2">
				{renderControls()}
				{(hasBotJump || hasConvJump || hasDocJump) && (
					<div className="flex flex-wrap items-center gap-2">
						{hasBotJump && (
							<Button
								type="button"
								onClick={() => onOpenBot!(item.botId!)}
								className="inline-flex h-6 items-center gap-1 rounded-xs px-1 text-meta font-medium text-blue hover:underline"
								data-attention-jump="bot"
								variant="ghost"
								size="xs"
							>
								<Bot {...uiIcon(14)} />
								Open bot
							</Button>
						)}
						{hasConvJump && (
							<Button
								type="button"
								onClick={() => onOpenConversation!(convId!)}
								className="inline-flex h-6 items-center gap-1 rounded-xs px-1 text-meta font-medium text-blue hover:underline"
								data-attention-jump="conversation"
								variant="ghost"
								size="xs"
							>
								<MessageSquare {...uiIcon(14)} />
								Open conversation
							</Button>
						)}
						{hasDocJump && (
							<Button
								type="button"
								onClick={() => onOpenDocument!(item.docId!)}
								className="inline-flex h-6 items-center gap-1 rounded-xs px-1 text-meta font-medium text-blue hover:underline"
								data-attention-jump="document"
								variant="ghost"
								size="xs"
							>
								<FileText {...uiIcon(14)} />
								Open document
							</Button>
						)}
					</div>
				)}
			</div>
			{actionError && !lost && (
				<p role="alert" className="text-meta text-red" data-attention-error={item.itemId}>
					{actionError}
				</p>
			)}
		</div>
	);
}

export interface AttentionSidebarRowProps extends AttentionActionCallbacks {
	item: AttentionItem;
	lost?: LostAttentionItem | undefined;
	now: number;
	expanded: boolean;
	onToggle: () => void;
	onReveal?: () => void;
	parent?: string;
}

/**
 * Compact 1-line sidebar row for a unified Cloud `AttentionItem` inside `Needs you`.
 * Clicking expands its action controls inline without leaving the sidebar.
 */
export function AttentionSidebarRow({
	item,
	lost,
	now,
	expanded,
	onToggle,
	onReveal,
	parent,
	onResolve,
	onForget,
	onAck,
	onOpenDocument,
	onOpenBot,
	onOpenConversation,
	onOpenAgent,
	nodes,
}: AttentionSidebarRowProps) {
	const title = attentionItemLabel(item);
	const lostApproval = Boolean(lost && item.kind === "host_approval" && isLostApprovalState(item.state));
	const lostApprovalLabel = lostApproval ? lostApprovalStateLabel(item.state) : undefined;
	const kindLabel = lostApprovalLabel ?? attentionKindLabel(item.kind, item.metadata);
	const rowId = `needs:attention:${item.itemId}`;
	const button = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		if (!expanded || !onReveal) return;
		button.current?.focus();
		onReveal();
	}, [expanded, onReveal]);

	return (
		<li className="ws-row group relative" data-attention-item={item.itemId} data-attention-kind={item.kind}>
			<Pressable
				ref={button}
				type="button"
				aria-expanded={expanded}
				data-active={expanded ? "true" : undefined}
				className="flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left ws-nav-row focus-visible:-outline-offset-2"
				{...tip(attentionItemTip(item))}
				onClick={onToggle}
				data-sidebar-row={rowId}
				data-sidebar-parent={parent}
				data-pinned-attention-row={item.itemId}
				variant="row"
			>
				<AttentionDot kind={item.kind} metadata={item.metadata} lostApprovalLabel={lostApprovalLabel} />
				<span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">{title}</span>
				<span className="hidden max-w-[76px] shrink-0 truncate rounded-xs bg-soft px-1.5 py-px text-meta text-subtle @min-[280px]/sidebar:inline-block">
					{kindLabel}
				</span>
				<span className="shrink-0 text-meta text-subtle tnum" data-status-slot="">
					{shortAgo(item.createdAt, now)}
				</span>
				<ChevronRight
					{...uiIcon(14)}
					className={cn(
						"shrink-0 text-subtle transition-transform duration-[140ms] motion-reduce:transition-none",
						expanded && "rotate-90",
					)}
				/>
			</Pressable>
			{expanded && (
				<div
					className={cn(
						"mt-1 mb-1 border-l-2 py-1 pr-1 pl-2.5",
						lostApproval ? "border-red-glyph" : "border-yellow-glyph",
					)}
					data-attention-inline-panel={item.itemId}
				>
					<AttentionItemBody
						item={item}
						lost={lost}
						compact
						{...(onResolve ? { onResolve } : {})}
						{...(onForget ? { onForget } : {})}
						{...(onAck ? { onAck } : {})}
						{...(onOpenDocument ? { onOpenDocument } : {})}
						{...(onOpenBot ? { onOpenBot } : {})}
						{...(onOpenConversation ? { onOpenConversation } : {})}
						{...(onOpenAgent ? { onOpenAgent } : {})}
						{...(nodes ? { nodes } : {})}
					/>
				</div>
			)}
		</li>
	);
}
