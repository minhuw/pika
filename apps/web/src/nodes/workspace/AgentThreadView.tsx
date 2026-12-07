import { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { StreamingMarkdown } from "../../components/StreamingMarkdown";
import { BUTTON, Callout, cx, Pill } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { useCopyFeedback } from "../../lib/clipboard";
import { classifyImageContent } from "../../lib/safe-image";
import { NodeRequestError } from "../channel";
import {
	agentLabel,
	homePath,
	isSpeculativeAgentId,
	reconcileOptimisticPromptsWithEntries,
	type AgentThreadState,
	type OptimisticUserPrompt,
	type SpeculativePhase,
	type StreamingBashState,
	type StreamingMessageState,
} from "../client";
import {
	sanitize,
	type AgentAttachEntry,
	type AgentCommand,
	type AgentImage,
	type AgentInfo,
	type AgentSignal,
	type AgentStopTaskResult,
	type AgentThinkingLevel,
	type AgentUIResponse,
	type ClientRole,
	type OversizedSessionEntryStub,
	type PendingAgentUIRequest,
	type SessionEntryRecord,
	type StopTaskTarget,
} from "../contract";
import { loadFilePathsSWR, normalizeFileListRoot, sharedFileListCache } from "../file-list-cache";
import type { NodeFiles } from "../files";
import { EMPTY_AGENT_MUTATION_META, type AgentMutationMeta, type ResolvedApprovalRecord } from "../optimistic-ledger";
import { resolveSlashCommands } from "../slash-commands";
import {
	AgentStreamTargetProvider,
	useAgentStream,
	useAgentStreamSource,
	useOptionalTargetAgentStream,
	type AgentStreamSource,
} from "./AgentStreamContext";
import {
	ComposerDock,
	type ComposerDockProps,
	type ComposerSubmitPayload,
	type HarnessChangedFileSummary,
	type HarnessSlashCommand,
} from "./ComposerDock";
import { DescendantInspector } from "./DescendantInspector";
import { parseCouncils, parseHerderRuns, parseSubagentTree, type DescendantSelection } from "./descendants";
import { FloatingHighlightsCard, type FloatingHighlightsCardProps, type FloatingHighlightsChangedFile } from "./FloatingHighlightsCard";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { isServiceTier, type ServiceTier } from "./hud/types";
import { isThinkingLevel, loadModelPreferences, saveLastSelection, type HarnessModelProvider, type ModelPreferences } from "./modelPreferences";
import { agentMark, StatusGlyph, WorkingRing } from "./status";
import type { SurfaceContextChip } from "./surfaceContext";
import { useDelayedPending } from "./useDelayedPending";
import { useLoadMoreScrollAnchor, useStickyScroll } from "./useStickyScroll";
import {
	collectWorklogKeys,
	groupTranscriptEntries,
	hasVisibleTranscriptItems,
	StreamingBashBlock,
	StreamingThinkingBlock,
	WorklogGroupView,
	type ApprovalResolutionItem,
	type AssistantProseItem,
	type TranscriptGroupItem,
} from "./WorklogGroup";

type ComposerTelemetryProp = ComposerDockProps extends { telemetry?: infer T } ? Exclude<T, undefined> : Record<string, unknown>;
type ComposerServiceTierProp = ComposerDockProps extends { serviceTier?: infer T } ? Exclude<T, undefined> : "standard" | "fast" | "flex";
type HighlightsChatroomsProp = FloatingHighlightsCardProps extends { chatrooms?: infer T }
	? Exclude<T, undefined>
	: readonly Record<string, unknown>[];

export interface AgentThreadViewProps {
	node: string;
	nodeName: string;
	home: string;
	agent?: AgentInfo;
	thread?: AgentThreadState;
	connected: boolean;
	clientRole?: ClientRole;
	providers?: readonly HarnessModelProvider[];
	filePaths?: readonly string[];
	files?: NodeFiles;
	changedFiles?: HarnessChangedFileSummary;
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void;
	highlightsOpen?: boolean;
	onOpenHighlights?: () => void;
	onCloseHighlights?: () => void;
	onReviewChanges?: () => void;
	onConnectProvider?: (providerId?: string) => void;
	onAttach: (agentId: string) => void;
	onDetach: (agentId: string) => void;
	onLoadMore?: (agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onCommand: (agentId: string, command: AgentCommand) => Promise<void>;
	/** Silent typing-triggered pre-warm callback for hibernated agents (Locked Decision #1). */
	onPrewarm?: (agentId: string) => void;
	/** True when the connected daemon advertises `"agent.atomic_config"`, enabling 1-RPC `set_model` with `thinking`. */
	supportsAtomicConfig?: boolean;
	onRespond: (agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop: (agentId: string, signal?: AgentSignal) => Promise<void>;
	/** RFC-008 typed Stop control (`agent.stopTask`) for subagents, Herder launch/run, and Council deliberations. */
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onArchive?: (agentId: string, archived: boolean) => Promise<void>;
	onDelete?: (agent: AgentInfo) => void;
	onOpenBrowser?: (agentId: string) => void;
	onOpenShell?: () => void;
	/** Transparent removable surface context chips forwarded to `ComposerDock`. */
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	/** Optional live HUD telemetry snapshot forwarded to `ComposerDock` (falls back to `agent.telemetry` when present). */
	telemetry?: ComposerTelemetryProp;
	/** Optional active service tier forwarded to `ComposerDock` (falls back to `agent.serviceTier` when present). */
	serviceTier?: ComposerServiceTierProp;
	/** Optional callback invoked when the user switches service tier in `ComposerDock`. */
	onChangeServiceTier?: (tier: ComposerServiceTierProp) => void | Promise<void>;
	/** Optional active chatroom summaries forwarded to `FloatingHighlightsCard`. */
	chatrooms?: HighlightsChatroomsProp;
	onSelectChatroom?: (room: string) => void;
	/** Optional isolated stream store source (`NodesClient`); falls back to `AgentStreamContext` / `WorkspaceRuntime` / static `thread` props. */
	streamSource?: AgentStreamSource | null;
	/** Optional 3-tier resolved slash commands (`NodesClient.resolveCommands`); falls back to `resolveSlashCommands("agent", thread?.availableCommands)`. */
	availableCommands?: readonly HarnessSlashCommand[];
	/** Per-agent optimistic mutation metadata from `NodesClient`'s `OptimisticLedger`. */
	mutationMeta?: AgentMutationMeta;
	/** Compact layout for the right-docked `CompanionAgentPane`. */
	compact?: boolean;
	/** Hide the internal thread header when embedded in a Workspace tab whose strip renders agent actions. */
	hideHeader?: boolean;
	/** Stable mount key carried across `draft -> pending:<nonce> -> realId` so transcript regions never remount. */
	mountKey?: string;
	/** True when `onCommand` writes optimistic prompts into `NodesClient` (`AgentThreadState.optimisticPrompts`). */
	storeOwnedOptimistic?: boolean;
}

/** Non-sticky SWR file list loader (`file-list-cache.ts`); retained under legacy export name for callers. */
export function loadFilePathsCached(files: NodeFiles, root: string, home?: string): Promise<string[]> {
	return loadFilePathsSWR(files, root, home ? { home } : undefined);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isOversizedStub(entry: AgentAttachEntry): entry is OversizedSessionEntryStub {
	return "oversized" in entry && entry.oversized === true;
}

function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
	return `${(size / (1024 * 1024)).toFixed(2)} MiB`;
}

function extractTextFromContent(content: unknown): {
	text: string;
	images: AgentImage[];
} {
	if (typeof content === "string") return { text: content, images: [] };
	if (!Array.isArray(content)) return { text: "", images: [] };
	const textParts: string[] = [];
	const images: AgentImage[] = [];
	for (const block of content) {
		const item = asRecord(block);
		if (!item) continue;
		if (item.type === "text" && typeof item.text === "string") textParts.push(item.text);
		else if (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
			images.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}
	return { text: textParts.join(""), images };
}

// =========================================================================
// Native Structured React Approval Cards (`(agentId, requestId)` keyed)
// Dual-View Persistent Compact 32px Settled Confirmation Row (Locked Decision #2)
// =========================================================================

function ApprovalOutcomeGlyph({
	tone,
	animate = true,
}: {
	tone: ResolvedApprovalRecord["outcomeTone"];
	animate?: boolean;
}) {
	if (tone === "positive") {
		return (
			<svg
				width="14"
				height="14"
				viewBox="0 0 16 16"
				fill="none"
				stroke="var(--color-green-glyph)"
				strokeWidth={1.8}
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
				className="shrink-0"
			>
				<path className={animate ? "pika-approval-check" : undefined} d="M3.2 8.4 6.5 11.6 12.8 4.6" />
			</svg>
		);
	}
	if (tone === "negative") {
		return (
			<svg
				width="14"
				height="14"
				viewBox="0 0 16 16"
				fill="none"
				stroke="var(--color-red-glyph)"
				strokeWidth={1.8}
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
				className="shrink-0"
			>
				<path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
			</svg>
		);
	}
	return (
		<svg
			width="14"
			height="14"
			viewBox="0 0 16 16"
			fill="none"
			stroke="var(--color-subtle)"
			strokeWidth={1.8}
			strokeLinecap="round"
			aria-hidden="true"
			className="shrink-0"
		>
			<path d="M4 8h8" />
		</svg>
	);
}

export interface SettledApprovalRowProps {
	tone: ResolvedApprovalRecord["outcomeTone"];
	decisionLabel: string;
	title: string;
	summary?: string;
	note?: string;
	syncing?: boolean;
	animateCheck?: boolean;
	className?: string;
}

/**
 * Shared 32px monochrome Graphite Flat Compact settled approval confirmation row (Locked Decision #2).
 * Used identically for both live-resolved `ApprovalCard` records and persisted `pika.approval_resolution` entries.
 */
export const SettledApprovalRow = memo(function SettledApprovalRow({
	tone,
	decisionLabel,
	title,
	summary,
	note,
	syncing = false,
	animateCheck = true,
	className,
}: SettledApprovalRowProps) {
	return (
		<div
			role="status"
			className={cx("flex min-h-[32px] items-center gap-2 px-2.5 py-1.5 text-[12px] leading-[1.35]", className)}
			data-approval-settled-row=""
			data-approval-tone={tone}
		>
			<ApprovalOutcomeGlyph tone={tone} animate={animateCheck} />
			<span className="shrink-0 font-medium text-ink" data-approval-decision="">
				{decisionLabel}
			</span>
			<span className="shrink-0 text-subtle" aria-hidden="true">
				·
			</span>
			<span className="min-w-0 truncate text-muted" data-approval-title="">
				{title}
			</span>
			{summary && summary !== title && (
				<span className="hidden min-w-0 truncate font-mono text-[11px] text-subtle sm:inline" data-approval-summary="">
					{summary}
				</span>
			)}
			{note && (
				<span className="min-w-0 truncate text-[11px] italic text-subtle" data-approval-note="">
					“{note}”
				</span>
			)}
			{syncing && (
				<span className="ml-auto shrink-0 text-[11px] text-subtle" data-approval-syncing="">
					Syncing…
				</span>
			)}
		</div>
	);
});

export interface ApprovalCardProps {
	agentId: string;
	/** Active pending request (present while awaiting decision, or via `resolved.pendingSnapshot` while in flight). */
	request?: PendingAgentUIRequest;
	/** Persistent resolved approval record (`in_flight` -> `settled`, retained permanently in transcript). */
	resolved?: ResolvedApprovalRecord;
	/** Persisted `pika.approval_resolution` session entry ID when backed by JSONL on disk. */
	entryId?: string;
	/** True when rendered directly from a persisted `pika.approval_resolution` entry (skips re-drawing check stroke on cold reload). */
	persisted?: boolean;
	/** Optional rollback error surfaced from `AgentMutationMeta` or direct `onRespond` failure. */
	rollbackError?: string;
	onRespond?: (requestId: string, response: AgentUIResponse) => Promise<void>;
}

const APPROVAL_BTN_PRESS =
	"transition-[background-color,border-color,color,scale] duration-(--dur-press) ease-(--ease-out-cubic) active:scale-[var(--scale-press)] motion-reduce:transition-none";

export function ApprovalCard({ agentId, request, resolved, entryId, persisted = false, rollbackError, onRespond }: ApprovalCardProps) {
	const effectiveRequest = request ?? resolved?.pendingSnapshot;
	const requestId = request?.id ?? resolved?.requestId ?? "";
	const method = effectiveRequest?.method ?? resolved?.method ?? "confirm";
	const initialPrefill = effectiveRequest?.method === "editor" ? (effectiveRequest.prefill ?? "") : "";

	const [inputValue, setInputValue] = useState(initialPrefill);
	const [note, setNote] = useState("");
	const [selectedFindings, setSelectedFindings] = useState<string[]>(() =>
		effectiveRequest?.method === "findings_picker"
			? effectiveRequest.payload.findings.filter((f) => f.recommended !== false).map((f) => f.id)
			: [],
	);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string>();
	const [rollbackNudge, setRollbackNudge] = useState(false);
	const dirtyRef = useRef(false);
	const prefill = effectiveRequest?.method === "editor" ? (effectiveRequest.prefill ?? "") : undefined;

	useEffect(() => {
		if (effectiveRequest?.method === "editor" && !dirtyRef.current) {
			setInputValue(prefill ?? "");
		}
	}, [effectiveRequest?.method, prefill]);

	const isResolved = resolved !== undefined;
	const isInFlight = resolved?.phase === "in_flight";
	const showSyncing = useDelayedPending(isInFlight, { showDelayMs: 350, minHoldMs: 300 });
	const busy = submitting || isInFlight;
	const displayError = !isResolved ? (error ?? rollbackError) : undefined;

	const submit = async (response: AgentUIResponse) => {
		if (!onRespond || !requestId || busy) return;
		setSubmitting(true);
		setError(undefined);
		setRollbackNudge(false);
		try {
			await onRespond(requestId, response);
		} catch (failure) {
			const isNotFound = failure instanceof NodeRequestError && failure.code === "not_found";
			if (!isNotFound) {
				setError(failure instanceof Error ? failure.message : String(failure));
				setRollbackNudge(true);
			}
		} finally {
			setSubmitting(false);
		}
	};

	const toggleFinding = (id: string) => {
		setSelectedFindings((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
	};

	return (
		<div
			className={cx(
				"relative overflow-hidden transition-[background-color,border-color,border-radius] duration-(--dur-panel) ease-(--ease-out-quint) motion-reduce:transition-none",
				isResolved
					? "rounded-[4px] border border-line bg-soft"
					: "rounded-[6px] border border-yellow-glyph/45 bg-sidebar shadow-sm",
				!isResolved && rollbackNudge && displayError && "pika-rollback-nudge",
			)}
			data-agent-approval={requestId}
			data-agent-id={agentId}
			data-approval-method={method}
			data-approval-phase={resolved ? resolved.phase : "pending"}
			{...(entryId ? { "data-entry-id": entryId } : {})}
		>
			{isInFlight && showSyncing && (
				<span
					aria-hidden="true"
					data-approval-syncing-hairline=""
					className="pika-hairline-sweep pointer-events-none absolute inset-x-0 top-0 h-[1.5px]"
				/>
			)}

			{resolved && (
				<SettledApprovalRow
					tone={resolved.outcomeTone}
					decisionLabel={resolved.decisionLabel}
					title={resolved.title}
					{...(resolved.summary ? { summary: resolved.summary } : {})}
					{...(resolved.note ? { note: resolved.note } : {})}
					syncing={isInFlight && showSyncing}
					animateCheck={!persisted}
				/>
			)}

			<div
				className={cx(
					"grid transition-[grid-template-rows,opacity] ease-(--ease-out-quint) motion-reduce:transition-none",
					isResolved
						? "pointer-events-none grid-rows-[0fr] opacity-0 duration-(--dur-panel)"
						: "grid-rows-[1fr] opacity-100 duration-[200ms]",
				)}
				aria-hidden={isResolved || undefined}
				data-approval-body-collapse={isResolved ? "collapsed" : "expanded"}
			>
				<div className="overflow-hidden">
					{effectiveRequest && (
						<div className="p-3.5">
							<div className="flex items-start justify-between gap-2">
								<div>
									<div className="text-[11px] font-semibold uppercase tracking-wide text-yellow">
										{effectiveRequest.method === "diff_review"
											? "Diff Review"
											: effectiveRequest.method === "findings_picker"
												? "Findings Picker"
												: effectiveRequest.method === "herder_review"
													? `Herder Review${effectiveRequest.payload.kind ? ` · ${effectiveRequest.payload.kind}` : ""}`
													: `Approval required (${effectiveRequest.method})`}
									</div>
									<h3 className="mt-0.5 text-[14px] font-semibold text-ink">
										{effectiveRequest.title || "Agent request"}
									</h3>
								</div>
								<span className="font-mono text-[11px] text-subtle">{effectiveRequest.id}</span>
							</div>

							{effectiveRequest.method === "diff_review" && (
								<div className="mt-2.5 space-y-2.5" data-card-diff-review="">
									<div className="flex flex-wrap items-center gap-2 text-[12px]">
										<code className="code-chip font-mono">{effectiveRequest.payload.path}</code>
										{effectiveRequest.payload.tool && <Pill>{effectiveRequest.payload.tool}</Pill>}
										{effectiveRequest.payload.existed === false && <Pill tone="green">new file</Pill>}
									</div>
									{effectiveRequest.payload.lintError && (
										<div className="rounded-[4px] border border-red/30 bg-red-soft px-2.5 py-1.5 text-[12px] text-red">
											{effectiveRequest.payload.lintError}
										</div>
									)}
									{effectiveRequest.payload.diff ? (
										<pre className="max-h-72 overflow-auto rounded-[4px] border border-line bg-page p-2.5 font-mono text-[12px] leading-relaxed">
											{effectiveRequest.payload.diff}
										</pre>
									) : (
										<div className="grid gap-2 md:grid-cols-2">
											<div>
												<div className="mb-1 text-[11px] font-medium text-subtle">Before</div>
												<pre className="max-h-60 overflow-auto rounded-[4px] border border-line bg-page p-2 font-mono text-[11px]">
													{effectiveRequest.payload.before || "(empty)"}
												</pre>
											</div>
											<div>
												<div className="mb-1 text-[11px] font-medium text-subtle">After</div>
												<pre className="max-h-60 overflow-auto rounded-[4px] border border-line bg-page p-2 font-mono text-[11px]">
													{effectiveRequest.payload.after || "(empty)"}
												</pre>
											</div>
										</div>
									)}
									<input
										type="text"
										value={note}
										onChange={(e) => setNote(e.target.value)}
										placeholder="Optional review note…"
										disabled={busy}
										aria-label="Diff review note"
										className="h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[13px] text-ink outline-none focus:border-accent"
										data-diff-review-note=""
									/>
									<div className="flex flex-wrap gap-2">
										<button
											type="button"
											disabled={busy}
											onClick={() => void submit({ choice: "apply", ...(note.trim() ? { note: note.trim() } : {}) })}
											className={cx(BUTTON.primary, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
											data-diff-apply=""
										>
											Apply
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => void submit({ choice: "approve", ...(note.trim() ? { note: note.trim() } : {}) })}
											className={cx(BUTTON.secondary, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
											data-diff-approve=""
										>
											Approve
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => void submit({ choice: "reject", ...(note.trim() ? { note: note.trim() } : {}) })}
											className={cx(BUTTON.secondary, "h-7 text-[12px] text-red", APPROVAL_BTN_PRESS)}
											data-diff-reject=""
										>
											Reject
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => void submit({ cancelled: true })}
											className={cx(BUTTON.quiet, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
											data-approval-cancel=""
										>
											Cancel
										</button>
									</div>
								</div>
							)}

							{effectiveRequest.method === "findings_picker" && (
								<div className="mt-2.5 space-y-2.5" data-card-findings-picker="">
									{effectiveRequest.payload.title && <p className="text-[12px] text-muted">{effectiveRequest.payload.title}</p>}
									<ul className="max-h-64 space-y-1.5 overflow-y-auto">
										{effectiveRequest.payload.findings.map((finding) => {
											const checked = selectedFindings.includes(finding.id);
											return (
												<li key={finding.id} className="rounded-[4px] border border-line bg-page px-2.5 py-2">
													<label className="flex cursor-pointer items-start gap-2">
														<input
															type="checkbox"
															checked={checked}
															disabled={busy}
															onChange={() => toggleFinding(finding.id)}
															className="mt-0.5 size-3.5 accent-accent"
															data-finding-checkbox={finding.id}
														/>
														<span className="min-w-0 flex-1">
															<span className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
																<span>{finding.title}</span>
																{finding.kind && <Pill>{finding.kind}</Pill>}
																{finding.effort && <Pill>effort: {finding.effort}</Pill>}
																{finding.risk && <Pill tone={finding.risk === "high" ? "red" : "neutral"}>risk: {finding.risk}</Pill>}
																{finding.recommended && <Pill tone="green">recommended</Pill>}
															</span>
															<p className="mt-0.5 text-[12px] text-muted">{finding.summary}</p>
															{finding.evidence && (
																<p className="mt-0.5 font-mono text-[11px] text-subtle">{finding.evidence}</p>
															)}
														</span>
													</label>
												</li>
											);
										})}
									</ul>
									<input
										type="text"
										value={note}
										onChange={(e) => setNote(e.target.value)}
										placeholder="Optional instructions for selected findings…"
										disabled={busy}
										aria-label="Findings picker note"
										className="h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[13px] text-ink outline-none focus:border-accent"
										data-findings-note=""
									/>
									<div className="flex flex-wrap gap-2">
										<button
											type="button"
											disabled={busy}
											onClick={() =>
												void submit({ selected: selectedFindings, ...(note.trim() ? { note: note.trim() } : {}) })
											}
											className={cx(BUTTON.primary, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
											data-findings-submit=""
										>
											Apply Selected ({selectedFindings.length})
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => void submit({ cancelled: true })}
											className={cx(BUTTON.quiet, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
											data-approval-cancel=""
										>
											Cancel
										</button>
									</div>
								</div>
							)}

							{effectiveRequest.method === "herder_review" && (
								<div className="mt-2.5 space-y-2.5" data-card-herder-review="">
									{(effectiveRequest.payload.markdown || effectiveRequest.payload.body || effectiveRequest.payload.summary) && (
										<div className="max-h-72 overflow-y-auto rounded-[4px] border border-line bg-page p-3 text-[13px]">
											<Markdown
												text={effectiveRequest.payload.markdown ?? effectiveRequest.payload.body ?? effectiveRequest.payload.summary ?? ""}
											/>
										</div>
									)}
									{effectiveRequest.payload.footerNote && <p className="text-[11px] text-subtle">{effectiveRequest.payload.footerNote}</p>}
									{effectiveRequest.payload.allowNote !== false && (
										<input
											type="text"
											value={note}
											onChange={(e) => setNote(e.target.value)}
											placeholder="Optional feedback or revision note…"
											disabled={busy}
											aria-label="Herder review note"
											className="h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[13px] text-ink outline-none focus:border-accent"
											data-herder-review-note=""
										/>
									)}
									<div className="flex flex-wrap gap-2">
										<button
											type="button"
											disabled={busy}
											onClick={() => void submit({ choice: "approve", ...(note.trim() ? { note: note.trim() } : {}) })}
											className={cx(BUTTON.primary, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
											data-herder-approve=""
										>
											Approve
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => void submit({ choice: "reject", ...(note.trim() ? { note: note.trim() } : {}) })}
											className={cx(BUTTON.secondary, "h-7 text-[12px] text-red", APPROVAL_BTN_PRESS)}
											data-herder-reject=""
										>
											Reject
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => void submit({ cancelled: true })}
											className={cx(BUTTON.quiet, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
											data-approval-cancel=""
										>
											Cancel
										</button>
									</div>
								</div>
							)}

							{effectiveRequest.method === "confirm" && effectiveRequest.message && (
								<p className="mt-1.5 whitespace-pre-wrap text-[13px] text-muted">{effectiveRequest.message}</p>
							)}
							{effectiveRequest.method === "select" && (
								<div className="mt-2.5 flex flex-wrap gap-1.5">
									{effectiveRequest.options.map((opt) => (
										<button
											key={opt}
											type="button"
											disabled={busy}
											onClick={() => void submit({ value: opt })}
											className={cx(BUTTON.secondary, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
											data-approval-option={opt}
										>
											{opt}
										</button>
									))}
									<button
										type="button"
										disabled={busy}
										onClick={() => void submit({ cancelled: true })}
										className={cx(BUTTON.quiet, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
										data-approval-cancel=""
									>
										Cancel
									</button>
								</div>
							)}
							{effectiveRequest.method === "confirm" && (
								<div className="mt-3 flex flex-wrap gap-2">
									<button
										type="button"
										disabled={busy}
										onClick={() => void submit({ confirmed: true })}
										className={cx(BUTTON.primary, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
										data-approval-approve=""
									>
										Approve
									</button>
									<button
										type="button"
										disabled={busy}
										onClick={() => void submit({ confirmed: false })}
										className={cx(BUTTON.secondary, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
										data-approval-deny=""
									>
										Deny
									</button>
									<button
										type="button"
										disabled={busy}
										onClick={() => void submit({ cancelled: true })}
										className={cx(BUTTON.quiet, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
										data-approval-cancel=""
									>
										Cancel
									</button>
								</div>
							)}
							{effectiveRequest.method === "input" && (
								<form
									className="mt-2.5 flex items-center gap-2"
									onSubmit={(event) => {
										event.preventDefault();
										void submit({ value: inputValue });
									}}
								>
									<input
										type="text"
										value={inputValue}
										placeholder={effectiveRequest.placeholder ?? "Enter response…"}
										disabled={busy}
										onChange={(event) => {
											dirtyRef.current = true;
											setInputValue(event.target.value);
										}}
										className="h-8 min-w-0 flex-1 rounded-[4px] border border-line-strong bg-page px-2.5 text-[13px] text-ink outline-none focus:border-accent"
										data-approval-input=""
									/>
									<button type="submit" disabled={busy} className={cx(BUTTON.primary, "h-8 text-[12px]", APPROVAL_BTN_PRESS)} data-approval-submit="">
										Submit
									</button>
									<button
										type="button"
										disabled={busy}
										onClick={() => void submit({ cancelled: true })}
										className={cx(BUTTON.quiet, "h-8 text-[12px]", APPROVAL_BTN_PRESS)}
										data-approval-cancel=""
									>
										Cancel
									</button>
								</form>
							)}
							{effectiveRequest.method === "editor" && (
								<form
									className="mt-2.5 space-y-2"
									onSubmit={(event) => {
										event.preventDefault();
										void submit({ value: inputValue });
									}}
								>
									<textarea
										value={inputValue}
										disabled={busy}
										rows={4}
										onChange={(event) => {
											dirtyRef.current = true;
											setInputValue(event.target.value);
										}}
										className="w-full rounded-[4px] border border-line-strong bg-page p-2 font-mono text-[12px] text-ink outline-none focus:border-accent"
										data-approval-editor=""
									/>
									<div className="flex gap-2">
										<button type="submit" disabled={busy} className={cx(BUTTON.primary, "h-7 text-[12px]", APPROVAL_BTN_PRESS)} data-approval-submit="">
											Submit
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => void submit({ cancelled: true })}
											className={cx(BUTTON.quiet, "h-7 text-[12px]", APPROVAL_BTN_PRESS)}
											data-approval-cancel=""
										>
											Cancel
										</button>
									</div>
								</form>
							)}
							{displayError && (
								<div
									role="alert"
									className="mt-2.5 rounded-[4px] border border-red/30 bg-red-soft px-2.5 py-1.5 text-[12px] text-red"
									data-approval-error=""
								>
									{displayError}
								</div>
							)}
						</div>
					)}
				</div>
			</div>
		</div>
	);
}

// =========================================================================
// DAG Session Entry Renderer
// =========================================================================

function EntryActionBar({
	entryId,
	copyTextValue,
	connected,
	onFork,
	onNavigateTree,
	className,
}: {
	entryId: string;
	copyTextValue?: string;
	connected: boolean;
	onFork: (entryId: string) => void;
	onNavigateTree: (targetId: string) => void;
	className?: string;
}) {
	const { copied, copy } = useCopyFeedback();
	return (
		<div
			className={cx(
				"mt-1.5 flex items-center gap-3 opacity-0 transition-opacity duration-(--dur-micro) ease-(--ease-standard) group-hover/entry:opacity-100 focus-within:opacity-100 motion-reduce:transition-none",
				className,
			)}
		>
			{copyTextValue && (
				<button
					type="button"
					onClick={() => void copy(copyTextValue)}
					className="text-[11px] text-subtle hover:text-ink"
					data-entry-copy={entryId}
				>
					{copied ? "Copied" : "Copy"}
				</button>
			)}
			<button
				type="button"
				disabled={!connected}
				onClick={() => onFork(entryId)}
				className="text-[11px] text-subtle hover:text-ink disabled:opacity-40"
				data-entry-fork={entryId}
			>
				Fork here
			</button>
			<button
				type="button"
				disabled={!connected}
				onClick={() => onNavigateTree(entryId)}
				className="text-[11px] text-subtle hover:text-ink disabled:opacity-40"
				data-entry-navigate={entryId}
			>
				Navigate branch
			</button>
		</div>
	);
}

export interface AssistantMessageSurfaceProps {
	/** Stable identity key (`handoffKeys.get(entryId) ?? entryId` or live `messageId`). */
	surfaceId: string;
	/** Persisted session entry ID once settled (undefined while actively streaming). */
	entryId?: string;
	text: string;
	images?: readonly AgentImage[];
	streaming: boolean;
	surface?: "agent" | "conversation";
	connected: boolean;
	compact?: boolean;
	onFork?: (entryId: string) => void;
	onNavigateTree?: (targetId: string) => void;
}

/**
 * Shared assistant message surface across live streaming and persisted `SessionEntry` states:
 * - Keeps identical component type, `StreamingMarkdown` frozen block keys, and DOM element identity
 *   when `handoffKeys` transfers `messageId -> entryId` on `entry_appended` (0 unmount/flicker).
 * - Reserves a fixed `20px` footer slot that crossfades (`120ms opacity`) from the working ring to
 *   `EntryActionBar` with 0px vertical layout jump.
 */
export const AssistantMessageSurface = memo(function AssistantMessageSurface({
	surfaceId,
	entryId,
	text,
	images,
	streaming,
	surface = "agent",
	connected,
	compact = false,
	onFork,
	onNavigateTree,
}: AssistantMessageSurfaceProps) {
	return (
		<div
			className={cx(
				"group/entry space-y-1.5 font-reading text-ink",
				compact ? "text-[13px] leading-[1.52]" : "text-[15px] leading-[1.62]",
			)}
			data-assistant-surface={surfaceId}
			{...(streaming
				? surface === "conversation"
					? { "data-conversation-streaming": surfaceId }
					: { "data-agent-streaming": surfaceId }
				: { "data-agent-assistant": "", ...(entryId ? { "data-entry-id": entryId } : {}) })}
		>
			{text && <StreamingMarkdown text={text} streaming={streaming} showCursor={streaming} />}
			{images && images.length > 0 && (
				<div className="flex flex-wrap gap-2">
					{images.map((img, index) => {
						const check = classifyImageContent(img);
						if (check.kind !== "allowed") return null;
						return (
							<img
								key={`${entryId ?? surfaceId}-img-${index}`}
								src={check.src}
								alt=""
								className="max-h-72 rounded-[6px] border border-line object-contain"
							/>
						);
					})}
				</div>
			)}
			<div
				className="relative mt-0.5 -mb-1 flex h-[16px] items-center"
				data-assistant-footer-slot={streaming ? "streaming" : "settled"}
			>
				<span
					aria-hidden={!streaming}
					className={cx(
						"inline-flex h-[16px] items-center gap-1.5 text-[11px] leading-none text-subtle transition-opacity duration-(--dur-micro) ease-(--ease-standard) motion-reduce:transition-none",
						streaming ? "opacity-100" : "pointer-events-none opacity-0",
					)}
				>
					{streaming && (
						<>
							<StatusGlyph mark="working" size={11} />
							<span>Streaming…</span>
						</>
					)}
				</span>
				{!streaming && entryId && onFork && onNavigateTree && (
					<div className="absolute inset-0 flex items-center">
						<EntryActionBar
							entryId={entryId}
							copyTextValue={text || undefined}
							connected={connected}
							onFork={onFork}
							onNavigateTree={onNavigateTree}
							className="mt-0 h-[16px]"
						/>
					</div>
				)}
			</div>
		</div>
	);
});

export const AssistantProseView = memo(function AssistantProseView({
	item,
	connected,
	compact = false,
	onFork,
	onNavigateTree,
}: {
	item: AssistantProseItem;
	connected: boolean;
	compact?: boolean;
	onFork: (entryId: string) => void;
	onNavigateTree: (targetId: string) => void;
}) {
	return (
		<AssistantMessageSurface
			surfaceId={item.id}
			entryId={item.id}
			text={item.text}
			images={item.images}
			streaming={false}
			connected={connected}
			compact={compact}
			onFork={onFork}
			onNavigateTree={onNavigateTree}
		/>
	);
});

export interface UserPromptBubbleProps {
	/** Stable identity key (`handoffKeys.get(entryId) ?? entryId` or live `optPrompt.id`). */
	surfaceId: string;
	/** Persisted session entry ID once settled (undefined while optimistic). */
	entryId?: string;
	text: string;
	imageCount: number;
	optimistic: boolean;
	surface?: "agent" | "conversation";
	connected: boolean;
	compact?: boolean;
	onFork?: (entryId: string) => void;
	onNavigateTree?: (targetId: string) => void;
}

/**
 * Shared user prompt bubble across optimistic (`t = 0ms`) and persisted `SessionEntry` states.
 * Keeping the exact same component type + `handoffKeys` key prevents DOM unmount/remount and
 * ensures `pika-bubble-morph` never replays when persisted `entry_appended` reconciles.
 */
export const UserPromptBubble = memo(function UserPromptBubble({
	surfaceId,
	entryId,
	text,
	imageCount,
	optimistic,
	surface = "agent",
	connected,
	compact = false,
	onFork,
	onNavigateTree,
}: UserPromptBubbleProps) {
	return (
		<div
			className={cx("group/entry relative mt-2.5 flex flex-col items-end first:mt-0", optimistic && "pika-bubble-morph")}
			data-user-surface={surfaceId}
			data-agent-user-prompt=""
			{...(optimistic
				? surface === "conversation"
					? { "data-conversation-optimistic-prompt": surfaceId }
					: { "data-agent-optimistic-prompt": surfaceId }
				: entryId
					? { "data-entry-id": entryId }
					: {})}
		>
			<div
				className={cx(
					"w-fit max-w-[82%] rounded-[10px] border border-line/70 bg-[var(--ws-subtle,var(--color-soft))] px-3 py-1.5 font-reading text-ink",
					compact ? "text-[13px] leading-[1.48]" : "text-[15px] leading-[1.52]",
				)}
			>
				{text && <p className="whitespace-pre-wrap break-words">{text}</p>}
				{imageCount > 0 && (
					<p className={cx("mt-1 text-muted", optimistic ? "text-[11.5px]" : "text-[11px]")}>
						{imageCount} attached image(s)
					</p>
				)}
			</div>
			{!optimistic && entryId && onFork && onNavigateTree && (
				<div className="absolute top-full right-1 z-10 flex h-[18px] items-center pt-0.5">
					<EntryActionBar
						entryId={entryId}
						copyTextValue={text || undefined}
						connected={connected}
						onFork={onFork}
						onNavigateTree={onNavigateTree}
						className="mt-0"
					/>
				</div>
			)}
		</div>
	);
});

export const SessionEntryView = memo(function SessionEntryView({
	entry,
	loadedContent,
	loadingEntry,
	connected,
	compact = false,
	onReadEntry,
	onFork,
	onNavigateTree,
}: {
	entry: AgentAttachEntry;
	loadedContent?: string;
	loadingEntry: boolean;
	connected: boolean;
	compact?: boolean;
	onReadEntry?: (entryId: string) => void;
	onFork: (entryId: string) => void;
	onNavigateTree: (targetId: string) => void;
}) {
	const showLoadingEntry = useDelayedPending(loadingEntry);

	if (isOversizedStub(entry)) {
		return (
			<div className="rounded-[6px] border border-line bg-sidebar/60 p-3 text-[12.5px]" data-oversized-entry={entry.id}>
				<div className="flex flex-wrap items-center gap-2">
					<span className="font-medium text-ink">Oversized entry</span>
					<span className="font-mono text-[11px] text-subtle">{entry.type}</span>
					<span className="tnum text-[11.5px] text-muted">{formatBytes(entry.byteLength)}</span>
					{!loadedContent && onReadEntry && (
						<button
							type="button"
							disabled={!connected || loadingEntry}
							onClick={() => onReadEntry(entry.id)}
							className={cx(BUTTON.secondary, "ml-auto inline-flex h-6 items-center gap-1.5 px-2 text-[11.5px]")}
							data-load-oversized={entry.id}
						>
							{showLoadingEntry && <WorkingRing size={10} />}
							<span>{showLoadingEntry ? "Streaming chunks…" : "Load full entry"}</span>
						</button>
					)}
				</div>
				{loadedContent ? (
					<pre
						className="mt-2 max-h-96 overflow-auto rounded-[4px] border border-line bg-page p-2 font-mono text-[11.5px] whitespace-pre-wrap"
						data-oversized-loaded={entry.id}
					>
						{loadedContent}
					</pre>
				) : (
					<pre className="mt-2 overflow-x-auto font-mono text-[11.5px] whitespace-pre-wrap text-muted">
						{sanitize(entry.preview)}
					</pre>
				)}
			</div>
		);
	}

	const rec = entry as SessionEntryRecord;
	const msg = asRecord(rec.message);
	const role = typeof msg?.role === "string" ? msg.role : rec.type;

	if (role === "user") {
		const { text, images } = extractTextFromContent(msg?.content);
		return (
			<UserPromptBubble
				surfaceId={rec.id}
				entryId={rec.id}
				text={text}
				imageCount={images.length}
				optimistic={false}
				connected={connected}
				compact={compact}
				onFork={onFork}
				onNavigateTree={onNavigateTree}
			/>
		);
	}

	if (rec.type === "compaction") {
		return (
			<div className="flex items-center gap-3 py-1 text-[11.5px] text-subtle" data-entry-compaction={rec.id}>
				<span className="h-px flex-1 bg-line" aria-hidden="true" />
				<span>Context compacted</span>
				<span className="h-px flex-1 bg-line" aria-hidden="true" />
			</div>
		);
	}

	return null;
});

/** Floating Graphite "Jump to bottom" chip shown when scrolled up away from live output. */
export function JumpToBottomChip({
	visible,
	hasUnread,
	onClick,
}: {
	visible: boolean;
	hasUnread: boolean;
	onClick: () => void;
}) {
	if (!visible) return null;
	return (
		<div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center">
			<button
				type="button"
				onClick={onClick}
				aria-label="Jump to bottom"
				data-jump-to-bottom=""
				data-jump-unread={hasUnread ? "true" : "false"}
				className="hud-pop pointer-events-auto inline-flex h-[28px] items-center gap-1.5 rounded-full border border-menu-line bg-float px-3 text-[12px] font-medium text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))] transition-[background-color,border-color,color,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent active:scale-[var(--scale-press)] motion-reduce:transition-none"
			>
				{hasUnread && (
					<span
						className="size-1.5 shrink-0 rounded-full bg-blue-glyph"
						data-jump-unread-dot=""
						aria-hidden="true"
					/>
				)}
				<span>Jump to bottom</span>
				<svg
					width="12"
					height="12"
					viewBox="0 0 16 16"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.6"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
					className="shrink-0 text-muted"
				>
					<path d="M8 3.25v9.5M4.25 9.25 8 13l3.75-3.75" />
				</svg>
			</button>
		</div>
	);
}

const EMPTY_HANDOFF_KEYS: ReadonlyMap<string, string> = new Map<string, string>();

export interface AgentLiveStreamRegionProps {
	streamSource: AgentStreamSource | null;
	node: string;
	agentId: string;
	surface?: "agent" | "conversation";
	grouped: readonly TranscriptGroupItem[];
	hasVisibleEntries: boolean;
	visibleOptimisticPrompts: readonly OptimisticUserPrompt[];
	loadedEntries?: Readonly<Record<string, string>>;
	loadingEntries: ReadonlySet<string>;
	fallbackStreamingMessages: readonly StreamingMessageState[];
	fallbackBashExecutions: readonly StreamingBashState[];
	running: boolean;
	connected: boolean;
	compact?: boolean;
	attaching?: boolean;
	emptyMessage: string;
	pendingWakingLabel: string;
	pendingThinkingLabel: string;
	onReadEntry?: (entryId: string) => void;
	onFork: (entryId: string) => void;
	onNavigateTree: (targetId: string) => void;
	onStreamMutate?: () => void;
	/** Active pending approval requests merged with `resolvedApprovals` under a single mounted `<ApprovalCard>` key. */
	pendingRequests?: readonly PendingAgentUIRequest[];
	/** Persistent resolved approval records rendered chronologically at their `anchorEntryId` slot. */
	resolvedApprovals?: readonly ResolvedApprovalRecord[];
	/** Optional active speculative phase driving staged status via `useDelayedPending`. */
	speculativePhase?: SpeculativePhase;
	/** Optional rollback info from `AgentMutationMeta.lastRollback` for approval lane errors. */
	lastRollback?: AgentMutationMeta["lastRollback"];
	onRespond?: (requestId: string, response: AgentUIResponse) => Promise<void>;
}

function speculativeStatusLabel(phase: SpeculativePhase, surface: "agent" | "conversation"): string {
	switch (phase) {
		case "creating_worktree":
			return "Creating worktree…";
		case "spawning":
			return surface === "conversation" ? "Starting conversation…" : "Starting agent…";
		case "attaching":
		case "hydrating":
			return "Hydrating session…";
		case "queued":
			return "Queued (worker pool busy)…";
	}
}

interface ApprovalRenderItem {
	requestId: string;
	request?: PendingAgentUIRequest;
	resolved?: ResolvedApprovalRecord;
	anchorEntryId: string | null;
}

function approvalResolutionToRecord(item: ApprovalResolutionItem): ResolvedApprovalRecord {
	return {
		requestId: item.requestId,
		method: item.method,
		title: item.title,
		...(item.summary ? { summary: item.summary } : {}),
		outcomeTone: item.outcomeTone,
		decisionLabel: item.decisionLabel,
		...(item.note ? { note: item.note } : {}),
		anchorEntryId: null,
		resolvedAt: item.resolvedAt,
		phase: "settled",
	};
}

/**
 * Isolated leaf transcript region subscribing directly to `AgentStreamStore` via `useSyncExternalStore`.
 * - High-frequency `message_update` / `bash_execution_update` ticks re-render ONLY this leaf and the active
 *   tail block (0 re-renders in `Workspace`, `AgentRail`, `AgentThreadView`, `ComposerDock`, or memoized completed items).
 * - Renders persisted `grouped` items and live streaming messages in one flat keyed array so `handoffKeys`
 *   transfers live `AssistantMessageSurface` DOM nodes into persisted entries with 0 unmount/flicker.
 * - Carries `StreamingThinkingBlock -> WorklogGroupView` disclosure state via controlled `ReadonlySet<string>` state.
 */
export const AgentLiveStreamRegion = memo(function AgentLiveStreamRegion({
	streamSource,
	node,
	agentId,
	surface = "agent",
	grouped,
	hasVisibleEntries,
	visibleOptimisticPrompts,
	loadedEntries,
	loadingEntries,
	fallbackStreamingMessages,
	fallbackBashExecutions,
	running,
	connected,
	compact = false,
	attaching = false,
	emptyMessage,
	pendingWakingLabel,
	pendingThinkingLabel,
	onReadEntry,
	onFork,
	onNavigateTree,
	onStreamMutate,
	pendingRequests = [],
	resolvedApprovals = [],
	speculativePhase,
	lastRollback,
	onRespond,
}: AgentLiveStreamRegionProps) {
	const stream = useAgentStream(streamSource, node, agentId);
	const liveStreamingMessages = stream ? stream.streamingMessages : fallbackStreamingMessages;
	const liveBashExecutions = stream ? stream.bashExecutions : fallbackBashExecutions;
	const handoffKeys = stream ? stream.handoffKeys : EMPTY_HANDOFF_KEYS;

	const [expandedWorklogKeys, setExpandedWorklogKeys] = useState<ReadonlySet<string>>(() => new Set());
	const [expandedLiveThinkingKeys, setExpandedLiveThinkingKeys] = useState<ReadonlySet<string>>(() => new Set());

	const handleToggleWorklogExpanded = useCallback((encodedKeys: string, next: boolean) => {
		const keys = encodedKeys.split("\0").filter(Boolean);
		if (keys.length === 0) return;
		setExpandedWorklogKeys((prev) => {
			const alreadyMatches = next ? keys.every((k) => prev.has(k)) : keys.every((k) => !prev.has(k));
			if (alreadyMatches) return prev;
			const copy = new Set(prev);
			for (const key of keys) {
				if (next) copy.add(key);
				else copy.delete(key);
			}
			return copy;
		});
		if (!next) {
			setExpandedLiveThinkingKeys((prev) => {
				if (keys.every((k) => !prev.has(k))) return prev;
				const copy = new Set(prev);
				for (const key of keys) copy.delete(key);
				return copy;
			});
		}
	}, []);

	const handleToggleLiveThinking = useCallback((turnKey: string, next: boolean) => {
		setExpandedWorklogKeys((prev) => {
			if (prev.has(turnKey) === next) return prev;
			const copy = new Set(prev);
			if (next) copy.add(turnKey);
			else copy.delete(turnKey);
			return copy;
		});
		setExpandedLiveThinkingKeys((prev) => {
			if (prev.has(turnKey) === next) return prev;
			const copy = new Set(prev);
			if (next) copy.add(turnKey);
			else copy.delete(turnKey);
			return copy;
		});
	}, []);

	const notifyStreamMutate = useEffectEvent(() => {
		onStreamMutate?.();
	});

	useEffect(() => {
		if (liveStreamingMessages.length > 0 || liveBashExecutions.length > 0) {
			notifyStreamMutate();
		}
	}, [liveBashExecutions, liveStreamingMessages]);

	const { anchoredApprovals, trailingApprovals } = useMemo(() => {
		const entryIdToGroupIndex = new Map<string, number>();
		const persistedApprovalRequestIds = new Set<string>();
		for (let i = 0; i < grouped.length; i++) {
			const item = grouped[i]!;
			if (item.kind === "worklog") {
				entryIdToGroupIndex.set(item.id, i);
				entryIdToGroupIndex.set(item.firstEntryId, i);
				entryIdToGroupIndex.set(item.lastEntryId, i);
				for (const id of item.entryIds) {
					entryIdToGroupIndex.set(id, i);
				}
			} else if (item.kind === "assistant") {
				entryIdToGroupIndex.set(item.id, i);
			} else if (item.kind === "approval_resolution") {
				entryIdToGroupIndex.set(item.entryId, i);
				persistedApprovalRequestIds.add(item.requestId);
			} else {
				entryIdToGroupIndex.set(item.entry.id, i);
			}
		}

		const merged: ApprovalRenderItem[] = [];
		const seenIds = new Set<string>(persistedApprovalRequestIds);
		for (const rec of resolvedApprovals) {
			if (seenIds.has(rec.requestId)) continue;
			seenIds.add(rec.requestId);
			merged.push({
				requestId: rec.requestId,
				...(rec.pendingSnapshot ? { request: rec.pendingSnapshot } : {}),
				resolved: rec,
				anchorEntryId: rec.anchorEntryId,
			});
		}
		for (const req of pendingRequests) {
			if (seenIds.has(req.id)) continue;
			seenIds.add(req.id);
			merged.push({
				requestId: req.id,
				request: req,
				anchorEntryId: null,
			});
		}

		const anchored = new Map<number, ApprovalRenderItem[]>();
		const trailing: ApprovalRenderItem[] = [];
		for (const item of merged) {
			const slot = item.anchorEntryId !== null ? entryIdToGroupIndex.get(item.anchorEntryId) : undefined;
			if (slot !== undefined) {
				const bucket = anchored.get(slot);
				if (bucket) bucket.push(item);
				else anchored.set(slot, [item]);
			} else {
				trailing.push(item);
			}
		}
		return { anchoredApprovals: anchored, trailingApprovals: trailing };
	}, [grouped, pendingRequests, resolvedApprovals]);

	const isEmpty =
		!hasVisibleEntries &&
		visibleOptimisticPrompts.length === 0 &&
		liveStreamingMessages.length === 0 &&
		liveBashExecutions.length === 0 &&
		resolvedApprovals.length === 0 &&
		speculativePhase === undefined;
	const showAttaching = useDelayedPending(attaching && isEmpty);
	const hasPendingWork =
		(visibleOptimisticPrompts.length > 0 || speculativePhase !== undefined) &&
		liveStreamingMessages.length === 0 &&
		liveBashExecutions.length === 0;
	const showSpeculativeStatus = useDelayedPending(hasPendingWork && speculativePhase !== undefined, {
		showDelayMs: 200,
		minHoldMs: 300,
	});
	const showPendingStatus = hasPendingWork && (speculativePhase !== undefined ? showSpeculativeStatus : true);
	const pendingStatusText = speculativePhase
		? speculativeStatusLabel(speculativePhase, surface)
		: visibleOptimisticPrompts.some((p) => p.waking)
			? pendingWakingLabel
			: pendingThinkingLabel;

	const renderApproval = (item: ApprovalRenderItem) => {
		const respondLane = `agent:${agentId}:respond:${item.requestId}`;
		const rollbackMsg = lastRollback?.lane === respondLane ? lastRollback.message : undefined;
		return (
			<ApprovalCard
				key={`${agentId}:${item.requestId}`}
				agentId={agentId}
				{...(item.request ? { request: item.request } : {})}
				{...(item.resolved ? { resolved: item.resolved } : {})}
				{...(rollbackMsg ? { rollbackError: rollbackMsg } : {})}
				{...(onRespond ? { onRespond } : {})}
			/>
		);
	};

	const nodes: ReactNode[] = [];

	if (isEmpty) {
		if (attaching) {
			if (showAttaching) {
				nodes.push(
					<div
						key="__attaching__"
						className="flex items-center justify-center gap-2 py-8 text-[12.5px] text-subtle"
						data-agent-attaching=""
					>
						<WorkingRing size={12} />
						<span>Loading thread…</span>
					</div>,
				);
			}
		} else {
			nodes.push(
				<p
					key="__empty__"
					className={cx("text-center text-[13px] text-subtle", surface === "conversation" ? "py-10" : "py-6")}
					{...(surface === "conversation" ? { "data-conversation-empty": "" } : { "data-agent-empty": "" })}
				>
					{emptyMessage}
				</p>,
			);
		}
	}

	const lastGroupIndex = grouped.length - 1;
	for (let index = 0; index < grouped.length; index++) {
		const item = grouped[index]!;
		const isLastGroup = index === lastGroupIndex;
		if (item.kind === "worklog") {
			const worklogKeys = collectWorklogKeys(item, handoffKeys);
			const isExpanded = worklogKeys.some((key) => expandedWorklogKeys.has(key));
			const hasExpandedLiveThinking = worklogKeys.some((key) => expandedLiveThinkingKeys.has(key));
			nodes.push(
				<WorklogGroupView
					key={item.id}
					block={item}
					isLive={running && isLastGroup}
					expanded={isExpanded}
					turnKey={worklogKeys.join("\0")}
					onToggleExpanded={handleToggleWorklogExpanded}
					defaultThinkingExpanded={hasExpandedLiveThinking}
					{...(connected ? { onFork, onNavigateTree } : {})}
				/>,
			);
		} else if (item.kind === "assistant") {
			const surfaceKey = handoffKeys.get(item.id) ?? item.id;
			nodes.push(
				<AssistantMessageSurface
					key={surfaceKey}
					surfaceId={surfaceKey}
					entryId={item.id}
					text={item.text}
					images={item.images}
					streaming={false}
					surface={surface}
					connected={connected}
					compact={compact}
					onFork={onFork}
					onNavigateTree={onNavigateTree}
				/>,
			);
		} else if (item.kind === "approval_resolution") {
			const approvalKey = handoffKeys.get(item.entryId) ?? item.id;
			const persistedRecord = approvalResolutionToRecord(item);
			nodes.push(
				<ApprovalCard
					key={approvalKey}
					agentId={agentId}
					entryId={item.entryId}
					persisted
					resolved={persistedRecord}
				/>,
			);
		} else {
			const entryKey = handoffKeys.get(item.entry.id) ?? item.entry.id;
			const userRecord = !isOversizedStub(item.entry) ? (item.entry as SessionEntryRecord) : undefined;
			const userMsg = userRecord ? asRecord(userRecord.message) : undefined;
			if (userRecord && userMsg?.role === "user") {
				const { text, images } = extractTextFromContent(userMsg.content);
				nodes.push(
					<UserPromptBubble
						key={entryKey}
						surfaceId={entryKey}
						entryId={userRecord.id}
						text={text}
						imageCount={images.length}
						optimistic={false}
						surface={surface}
						connected={connected}
						compact={compact}
						onFork={onFork}
						onNavigateTree={onNavigateTree}
					/>,
				);
			} else {
				nodes.push(
					<SessionEntryView
						key={entryKey}
						entry={item.entry}
						loadedContent={loadedEntries?.[item.entry.id]}
						loadingEntry={loadingEntries.has(item.entry.id)}
						connected={connected}
						compact={compact}
						{...(onReadEntry ? { onReadEntry } : {})}
						onFork={onFork}
						onNavigateTree={onNavigateTree}
					/>,
				);
			}
		}
		const anchoredHere = anchoredApprovals.get(index);
		if (anchoredHere) {
			for (const approval of anchoredHere) {
				nodes.push(renderApproval(approval));
			}
		}
	}

	for (const prompt of visibleOptimisticPrompts) {
		nodes.push(
			<UserPromptBubble
				key={prompt.id}
				surfaceId={prompt.id}
				text={prompt.text}
				imageCount={prompt.imageCount}
				optimistic={true}
				surface={surface}
				connected={connected}
				compact={compact}
			/>,
		);
	}

	if (showPendingStatus) {
		nodes.push(
			<div
				key="__pending-status__"
				className="row-in inline-flex items-center gap-2 py-1 text-[12.5px] text-subtle"
				{...(speculativePhase ? { "data-speculative-phase": speculativePhase } : {})}
				{...(surface === "conversation"
					? { "data-conversation-pending-status": "" }
					: { "data-agent-pending-status": "" })}
			>
				<StatusGlyph mark="working" size={11} />
				<span>{pendingStatusText}</span>
			</div>,
		);
	}

	for (const msg of liveStreamingMessages) {
		if (msg.thinking) {
			nodes.push(
				<StreamingThinkingBlock
					key={`thinking:${msg.messageId}`}
					thinking={msg.thinking}
					expanded={expandedWorklogKeys.has(msg.messageId)}
					turnKey={msg.messageId}
					onToggleExpanded={handleToggleLiveThinking}
				/>,
			);
		}
		nodes.push(
			<AssistantMessageSurface
				key={msg.messageId}
				surfaceId={msg.messageId}
				text={msg.text}
				streaming={true}
				surface={surface}
				connected={connected}
				compact={compact}
			/>,
		);
	}

	for (const bash of liveBashExecutions) {
		nodes.push(
			<StreamingBashBlock
				key={`bash:${bash.id}`}
				id={bash.id}
				command={bash.command}
				stdout={bash.stdout}
				stderr={bash.stderr}
			/>,
		);
	}

	for (const approval of trailingApprovals) {
		nodes.push(renderApproval(approval));
	}

	return <>{nodes}</>;
});

export function LiveDescendantInspector({
	selection,
	fallbackSubagents,
	fallbackHerderRuns,
	fallbackCouncils,
	connected,
	onClose,
	onStopTask,
}: {
	selection: DescendantSelection;
	fallbackSubagents?: Record<string, unknown>;
	fallbackHerderRuns?: Readonly<Record<string, Record<string, unknown>>>;
	fallbackCouncils?: Readonly<Record<string, Record<string, unknown>>>;
	connected: boolean;
	onClose: () => void;
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
}) {
	const stream = useOptionalTargetAgentStream();
	const subagentsTelemetry = stream?.subagentsTelemetry ?? fallbackSubagents;
	const herderRuns = stream && Object.keys(stream.herderRuns).length > 0 ? stream.herderRuns : fallbackHerderRuns;
	const councils = stream?.councils ?? fallbackCouncils;

	const liveSelection = useMemo<DescendantSelection>(() => {
		switch (selection.kind) {
			case "subagent": {
				const found = parseSubagentTree(subagentsTelemetry).nodes.find((n) => n.subagentId === selection.node.subagentId);
				return found ? { kind: "subagent", node: found } : selection;
			}
			case "herder_run": {
				const found = parseHerderRuns(herderRuns).find((r) => r.runId === selection.run.runId);
				return found ? { kind: "herder_run", run: found } : selection;
			}
			case "herder_step": {
				const foundRun = parseHerderRuns(herderRuns).find((r) => r.runId === selection.run.runId);
				const foundStep = foundRun?.steps.find((s) => s.stepId === selection.step.stepId);
				return foundRun && foundStep ? { kind: "herder_step", run: foundRun, step: foundStep } : selection;
			}
			case "council": {
				const found = parseCouncils(councils).find((c) => c.councilId === selection.council.councilId);
				return found ? { kind: "council", council: found } : selection;
			}
			case "council_advisor": {
				const foundCouncil = parseCouncils(councils).find((c) => c.councilId === selection.council.councilId);
				const foundAdvisor = foundCouncil?.advisors.find((a) => a.advisorId === selection.advisor.advisorId);
				return foundCouncil && foundAdvisor ? { kind: "council_advisor", council: foundCouncil, advisor: foundAdvisor } : selection;
			}
		}
	}, [councils, herderRuns, selection, subagentsTelemetry]);

	return (
		<DescendantInspector
			selection={liveSelection}
			connected={connected}
			onClose={onClose}
			{...(onStopTask ? { onStopTask } : {})}
		/>
	);
}

function MoreDotsGlyph() {
	return (
		<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
			<circle cx="3.5" cy="8" r="1.25" />
			<circle cx="8" cy="8" r="1.25" />
			<circle cx="12.5" cy="8" r="1.25" />
		</svg>
	);
}

export interface AgentOverflowMenuProps {
	agent: AgentInfo;
	home: string;
	connected: boolean;
	running: boolean;
	compacting?: boolean;
	onCommand: (agentId: string, command: AgentCommand) => Promise<void>;
	onStop: (agentId: string, signal?: AgentSignal) => Promise<void>;
	onArchive?: (agentId: string, archived: boolean) => Promise<void>;
	onDelete?: (agent: AgentInfo) => void;
	onOpenBrowser?: (agentId: string) => void;
	onOpenShell?: () => void;
	onOpenDesktop?: () => void;
	onError?: (error: unknown) => void;
	triggerClassName?: string;
}

/** Shared `⋯` thread overflow menu used in the v2 top strip, WorkspaceView's TabStrip, and standalone headers. */
export function AgentOverflowMenu({
	agent,
	home,
	connected,
	running,
	compacting = false,
	onCommand,
	onStop,
	onArchive,
	onDelete,
	onOpenBrowser,
	onOpenShell,
	onOpenDesktop,
	onError,
	triggerClassName,
}: AgentOverflowMenuProps) {
	const reportError = (failure: unknown) => {
		onError?.(failure);
	};
	const hasSurfaceActions = Boolean(onOpenShell || onOpenBrowser || onOpenDesktop);

	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger
				type="button"
				aria-label="Thread actions"
				data-tip="Thread actions"
				data-agent-overflow-menu=""
				className={
					triggerClassName ??
					"inline-flex size-7 items-center justify-center rounded-[6px] ws-ghost outline-none focus-visible:outline-2 focus-visible:outline-accent"
				}
			>
				<MoreDotsGlyph />
			</DropdownMenuTrigger>
			<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[200px]" data-agent-overflow-content="">
				{hasSurfaceActions && (
					<>
						{onOpenShell && (
							<DropdownMenuItem disabled={!connected} onClick={() => onOpenShell()} data-open-shell-tab="">
								New Shell
							</DropdownMenuItem>
						)}
						{onOpenBrowser && (
							<DropdownMenuItem disabled={!connected} onClick={() => onOpenBrowser(agent.agentId)} data-open-browser-tab="">
								Open Browser
							</DropdownMenuItem>
						)}
						{onOpenDesktop && (
							<DropdownMenuItem disabled={!connected} onClick={() => onOpenDesktop()} data-open-desktop="">
								Open Desktop
							</DropdownMenuItem>
						)}
						<DropdownMenuSeparator />
					</>
				)}
				<DropdownMenuItem
					disabled={!connected || compacting}
					onClick={() => void onCommand(agent.agentId, { type: "compact" }).catch(reportError)}
					data-agent-compact=""
				>
					{compacting ? "Compacting…" : "Compact"}
				</DropdownMenuItem>
				<DropdownMenuItem
					disabled={!connected}
					onClick={() =>
						void onCommand(agent.agentId, { type: "new_session", parentSession: agent.sessionId }).catch(reportError)
					}
					data-agent-new-session=""
				>
					New Session
				</DropdownMenuItem>
				{onArchive && (
					<DropdownMenuItem
						disabled={!connected}
						onClick={() => void onArchive(agent.agentId, !agent.archived).catch(reportError)}
						data-agent-archive=""
					>
						{agent.archived ? "Unarchive" : "Archive"}
					</DropdownMenuItem>
				)}
				{(running || onDelete) && <DropdownMenuSeparator />}
				{running && (
					<DropdownMenuItem
						variant="destructive"
						disabled={!connected}
						onClick={() => void onStop(agent.agentId, "SIGTERM").catch(reportError)}
						data-agent-stop=""
					>
						Stop process
					</DropdownMenuItem>
				)}
				{onDelete && (
					<DropdownMenuItem
						variant="destructive"
						onClick={() => onDelete(agent)}
						data-agent-delete=""
					>
						Delete
					</DropdownMenuItem>
				)}
				{(agent.cwd || agent.pid !== undefined) && (
					<>
						<DropdownMenuSeparator />
						<div className="space-y-0.5 px-2 py-1 font-mono text-[11px] text-subtle select-text">
							{agent.cwd && (
								<div className="truncate" data-tip={agent.cwd} data-agent-cwd="">
									{homePath(agent.cwd, home)}
								</div>
							)}
							{agent.pid !== undefined && (
								<div className="tabular-nums" data-agent-pid={agent.pid}>
									pid {agent.pid}
								</div>
							)}
						</div>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

// =========================================================================
// Main `AgentThreadView`
// =========================================================================

export type { OptimisticUserPrompt };

/**
 * Reconciles pending optimistic user prompt bubbles against newly arrived `SessionEntry` records so
 * submitted prompts appear at 0 ms and seamlessly hand off to persisted entries with zero duplication.
 * Anchored on `baselineLastEntryId` so upward `loadMore` prepends never shift indices or corrupt dedup.
 */
export function filterUnmatchedOptimisticPrompts(
	prompts: readonly OptimisticUserPrompt[],
	agentId: string | undefined,
	entries: readonly AgentAttachEntry[],
): OptimisticUserPrompt[] {
	return reconcileOptimisticPromptsWithEntries(prompts, agentId, entries).remaining;
}

export interface AgentThreadTranscriptBodyProps {
	node: string;
	nodeName: string;
	home: string;
	agent: AgentInfo;
	thread?: AgentThreadState;
	connected: boolean;
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void;
	highlightsOpen?: boolean;
	onCloseHighlights?: () => void;
	onAttach: (agentId: string) => void;
	onDetach: (agentId: string) => void;
	onLoadMore?: (agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onCommand: (agentId: string, command: AgentCommand) => Promise<void>;
	onRespond: (agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop: (agentId: string, signal?: AgentSignal) => Promise<void>;
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onArchive?: (agentId: string, archived: boolean) => Promise<void>;
	onDelete?: (agent: AgentInfo) => void;
	onOpenBrowser?: (agentId: string) => void;
	onOpenShell?: () => void;
	chatrooms?: HighlightsChatroomsProp;
	onSelectChatroom?: (room: string) => void;
	telemetry?: ComposerTelemetryProp;
	streamSource?: AgentStreamSource | null;
	mutationMeta?: AgentMutationMeta;
	/** Combined store-owned or standalone fallback optimistic prompts for this agent. */
	visibleOptimisticPrompts: readonly OptimisticUserPrompt[];
	/** Monotonic counter incremented when the composer submits a prompt to force-pin sticky scroll. */
	scrollPinTrigger?: number;
	/** Stable key preserved across `draft -> pending:<nonce> -> realId` so the stream leaf never remounts. */
	mountKey?: string;
	compact?: boolean;
	hideHeader?: boolean;
	/** Set false when the enclosing view docks the full-height right Inspector rail beside transcript + composer. */
	renderInspector?: boolean;
	onCommandError?: (message: string | undefined) => void;
}

/**
 * Shared transcript region (header, interrupted banner, FloatingHighlightsCard, scrollable
 * `AgentLiveStreamRegion`, JumpToBottomChip, and LiveDescendantInspector) used by both
 * standalone `AgentThreadView` and unified 0-unmount `ThreadTabShell`.
 */
export function AgentThreadTranscriptBody({
	node,
	home,
	agent,
	thread,
	connected,
	changedFileItems,
	onSelectChangedFile,
	highlightsOpen,
	onCloseHighlights,
	onAttach,
	onDetach,
	onLoadMore,
	onReadEntry,
	onCommand,
	onRespond,
	onStop,
	onStopTask,
	onArchive,
	onDelete,
	onOpenBrowser,
	onOpenShell,
	chatrooms,
	onSelectChatroom,
	telemetry,
	streamSource,
	mutationMeta,
	visibleOptimisticPrompts,
	scrollPinTrigger = 0,
	mountKey,
	compact = false,
	hideHeader = false,
	renderInspector = true,
	onCommandError,
}: AgentThreadTranscriptBodyProps) {
	const hudCtx = useHudTelemetry();
	const resolvedStreamSource = useAgentStreamSource(streamSource);
	const agentId = agent.agentId;
	const isSpeculative = isSpeculativeAgentId(agentId);

	const attachAgent = useEffectEvent((_targetNode: string, id: string) => onAttach(id));
	const detachAgent = useEffectEvent((_targetNode: string, id: string) => onDetach(id));
	useEffect(() => {
		if (!connected || !agentId || isSpeculativeAgentId(agentId)) return;
		attachAgent(node, agentId);
		return () => detachAgent(node, agentId);
	}, [agentId, connected, node]);

	const [loadingMore, setLoadingMore] = useState(false);
	const [loadingEntries, setLoadingEntries] = useState<ReadonlySet<string>>(() => new Set());
	const [localHighlightsOpen, setLocalHighlightsOpen] = useState(false);
	const [inspectedDescendant, setInspectedDescendant] = useState<DescendantSelection | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const prevAgentIdRef = useRef(agentId);

	useEffect(() => {
		if (prevAgentIdRef.current !== agentId) {
			const prevWasSpec = isSpeculativeAgentId(prevAgentIdRef.current);
			prevAgentIdRef.current = agentId;
			if (!prevWasSpec) {
				setInspectedDescendant(null);
			}
		}
	}, [agentId]);

	const modeLabel = useMemo(() => {
		const modes = (agent.sessionModes ?? []).map((mode) => mode.trim().toLowerCase()).filter(Boolean);
		const labels: string[] = [modes.includes("selfdrive") ? "Selfdrive" : "Interactive"];
		for (const mode of modes) {
			if (mode === "selfdrive" || mode === "interactive") continue;
			const pretty = mode[0]!.toUpperCase() + mode.slice(1);
			if (!labels.includes(pretty)) labels.push(pretty);
		}
		return labels.join(" · ");
	}, [agent.sessionModes]);

	const entries = thread?.entries ?? [];
	const fallbackStreamingMessages = thread?.streamingMessages ?? [];
	const fallbackBashExecutions = thread?.bashExecutions ?? [];
	const notices = thread?.notices ?? [];
	const pendingRequests = useMemo(() => agent.pendingRequests ?? [], [agent.pendingRequests]);
	const resolvedApprovals = useMemo(() => thread?.resolvedApprovals ?? [], [thread?.resolvedApprovals]);
	const grouped = useMemo(() => groupTranscriptEntries(entries), [entries]);
	const hasVisibleEntries = useMemo(() => hasVisibleTranscriptItems(grouped), [grouped]);

	const stableRegionKey = mountKey
		? `${node}:${mountKey}`
		: thread?.speculativeNonce
			? `${node}:spec:${thread.speculativeNonce}`
			: `${node}:${agentId}`;

	const showLoadingMore = useDelayedPending(loadingMore);
	const anchorThreadKey = `${stableRegionKey}:${thread?.sessionId ?? agent.sessionId ?? ""}`;
	useLoadMoreScrollAnchor(scrollRef, entries[0]?.id ?? null, entries.length, anchorThreadKey);
	const { isDetached, hasUnread, scrollToBottom, onContentMutate } = useStickyScroll({
		scrollRef,
		contentRef,
		threadKey: stableRegionKey,
		enabled: true,
	});

	const prevPinTriggerRef = useRef(scrollPinTrigger);
	useEffect(() => {
		if (scrollPinTrigger !== prevPinTriggerRef.current) {
			prevPinTriggerRef.current = scrollPinTrigger;
			onContentMutate({ forcePin: true });
		}
	}, [onContentMutate, scrollPinTrigger]);

	const prevTranscriptRef = useRef<{ key: string | null; count: number }>({ key: null, count: 0 });
	useEffect(() => {
		const nextCount = grouped.length + visibleOptimisticPrompts.length + pendingRequests.length + resolvedApprovals.length;
		if (prevTranscriptRef.current.key === anchorThreadKey && nextCount > prevTranscriptRef.current.count) {
			onContentMutate();
		}
		prevTranscriptRef.current = { key: anchorThreadKey, count: nextCount };
	}, [
		anchorThreadKey,
		grouped.length,
		onContentMutate,
		pendingRequests.length,
		resolvedApprovals.length,
		visibleOptimisticPrompts.length,
	]);

	const runCmd = useCallback(
		async (command: AgentCommand) => {
			onCommandError?.(undefined);
			try {
				await onCommand(agentId, command);
			} catch (failure) {
				onCommandError?.(failure instanceof Error ? failure.message : String(failure));
			}
		},
		[agentId, onCommand, onCommandError],
	);

	const handleForkEntry = useCallback(
		(entryId: string) => {
			void runCmd({ type: "fork", entryId });
		},
		[runCmd],
	);

	const handleNavigateTreeEntry = useCallback(
		(targetId: string) => {
			void runCmd({ type: "navigate_tree", targetId });
		},
		[runCmd],
	);

	const handleReadEntry = useCallback(
		async (entryId: string) => {
			if (!onReadEntry) return;
			let alreadyLoading = false;
			setLoadingEntries((prev) => {
				if (prev.has(entryId)) {
					alreadyLoading = true;
					return prev;
				}
				return new Set(prev).add(entryId);
			});
			if (alreadyLoading) return;
			try {
				await onReadEntry(agentId, entryId);
			} catch (failure) {
				onCommandError?.(failure instanceof Error ? failure.message : String(failure));
			} finally {
				setLoadingEntries((prev) => {
					const next = new Set(prev);
					next.delete(entryId);
					return next;
				});
			}
		},
		[agentId, onCommandError, onReadEntry],
	);

	const handleReadEntryAction = useMemo(
		() => (onReadEntry ? (id: string) => void handleReadEntry(id) : undefined),
		[handleReadEntry, onReadEntry],
	);

	const handleStreamMutate = useCallback(() => {
		onContentMutate();
	}, [onContentMutate]);

	const handleRespondApproval = useCallback(
		(requestId: string, response: AgentUIResponse) => onRespond(agentId, requestId, response),
		[agentId, onRespond],
	);

	const handleLoadMore = async () => {
		if (!onLoadMore || !entries[0] || loadingMore) return;
		setLoadingMore(true);
		onCommandError?.(undefined);
		try {
			await onLoadMore(agentId, entries[0].id);
		} catch (failure) {
			onCommandError?.(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setLoadingMore(false);
		}
	};

	const runState = thread?.runState ?? agent.runState;
	const running = runState === "running" || runState === "waiting_approval" || runState === "queued";
	const interrupted = !isSpeculative && (runState === "interrupted" || Boolean(thread?.hostExit));
	const attaching =
		connected &&
		!isSpeculative &&
		runState !== "hibernated" &&
		thread?.speculativePhase === undefined &&
		(thread === undefined || thread.hydrationState === "loading");
	const effectiveMutationMeta = mutationMeta ?? EMPTY_AGENT_MUTATION_META;
	const compacting = Boolean(thread?.compacting || effectiveMutationMeta.compactingSince);

	const agentHudMeta = agent as AgentInfo & { telemetry?: ComposerTelemetryProp };
	const threadHudMeta = thread as (AgentThreadState & { telemetry?: ComposerTelemetryProp }) | undefined;
	const resolvedTelemetry = telemetry ?? hudCtx?.telemetry ?? threadHudMeta?.telemetry ?? agentHudMeta.telemetry;
	const effectiveHighlightsOpen = highlightsOpen ?? localHighlightsOpen;
	const handleCloseHighlights = onCloseHighlights ?? (() => setLocalHighlightsOpen(false));
	const swarmActive = Boolean(agent.sessionModes?.some((m) => m.trim().toLowerCase() === "swarm"));
	const resolvedChatrooms =
		chatrooms ??
		hudCtx?.chatrooms ??
		(resolvedTelemetry && typeof resolvedTelemetry === "object" && "chatrooms" in resolvedTelemetry
			? (resolvedTelemetry as { chatrooms?: HighlightsChatroomsProp }).chatrooms
			: undefined);
	const resolvedOnSelectChatroom = onSelectChatroom ?? hudCtx?.onSelectChatroom;
	const highlightsHudProps = {
		...(resolvedChatrooms !== undefined ? { chatrooms: resolvedChatrooms } : {}),
		...(resolvedOnSelectChatroom ? { onSelectChatroom: resolvedOnSelectChatroom } : {}),
	} as unknown as Partial<FloatingHighlightsCardProps>;

	const mark = agentMark({ ...agent, runState });
	const statusLabel: Record<typeof runState, string> = {
		idle: "Idle",
		running: "Running",
		waiting_input: "Ready",
		waiting_approval: "Waiting for approval",
		interrupted: "Interrupted",
		hibernated: "Hibernated",
		queued: "Queued",
	};
	const statusInk: Record<typeof runState, string> = {
		idle: "text-subtle",
		running: "text-blue",
		waiting_input: "text-subtle",
		waiting_approval: "text-yellow",
		interrupted: "text-red",
		hibernated: "text-subtle",
		queued: "text-blue",
	};

	return (
		<>
			{!hideHeader && (
				<header className="flex h-10 shrink-0 items-center gap-2 border-b border-line bg-[var(--ws-inset,var(--color-page))] px-4 text-[12.5px]">
					<div className="flex min-w-0 flex-1 items-center gap-2">
						<StatusGlyph mark={mark} size={12} />
						<span className="truncate font-semibold text-ink" data-agent-title="">
							{agentLabel(agent)}
						</span>
						<span className={cx("shrink-0 text-[11.5px] font-medium", statusInk[runState])}>
							{statusLabel[runState]}
						</span>
						<span className="min-w-0 truncate font-mono text-[11.5px] text-subtle" data-tip={agent.cwd}>
							{homePath(agent.cwd, home)}
						</span>
					</div>

					{!isSpeculative && (
						<div className="ml-auto flex shrink-0 items-center gap-1">
							{onOpenBrowser && (
								<button
									type="button"
									disabled={!connected}
									onClick={() => onOpenBrowser(agent.agentId)}
									className="inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[12px] ws-ghost disabled:opacity-45"
									data-tip="Open BrowserTab for this agent"
									data-open-browser-tab=""
								>
									<Icon name="globe" size={13} />
									Browser
								</button>
							)}
							{onOpenShell && (
								<button
									type="button"
									disabled={!connected}
									onClick={onOpenShell}
									className="inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[12px] ws-ghost disabled:opacity-45"
									data-tip="Open auxiliary ShellTab"
									data-open-shell-tab=""
								>
									<Icon name="terminal" size={13} />
									Shell
								</button>
							)}
							<AgentOverflowMenu
								agent={agent}
								home={home}
								connected={connected}
								running={running}
								compacting={compacting}
								onCommand={async (id, command) => {
									onCommandError?.(undefined);
									await onCommand(id, command);
								}}
								onStop={async (id, signal) => {
									onCommandError?.(undefined);
									await onStop(id, signal);
								}}
								{...(onArchive
									? {
											onArchive: async (id, archived) => {
												onCommandError?.(undefined);
												await onArchive(id, archived);
											},
										}
									: {})}
								{...(onDelete ? { onDelete } : {})}
								onError={(failure) => onCommandError?.(failure instanceof Error ? failure.message : String(failure))}
							/>
						</div>
					)}
				</header>
			)}

			{interrupted && (
				<div className="shrink-0 border-b border-line bg-red/5 px-5 py-2.5" data-agent-interrupted="">
					<div className="mx-auto w-full max-w-[780px]">
						<Callout tone="red" title="Agent worker exited unexpectedly (interrupted)">
							<div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
								<span>
									{thread?.hostExit
										? `Worker exited${thread.hostExit.code !== null ? ` with code ${thread.hostExit.code}` : ""}${thread.hostExit.signal ? ` (${thread.hostExit.signal})` : ""}. `
										: ""}
									Pending tool calls were not auto-replayed to protect against duplicate side effects.
								</span>
								<button
									type="button"
									disabled={!connected}
									onClick={() => void runCmd({ type: "prompt", message: "Continue" })}
									className={cx(BUTTON.primary, "h-7 px-3 text-[12px]")}
									data-agent-continue=""
								>
									Continue
								</button>
							</div>
						</Callout>
					</div>
				</div>
			)}

			<div className="relative flex min-h-0 flex-1">
				<div className="@container relative flex min-h-0 min-w-0 flex-1 flex-col">
					<div
						ref={scrollRef}
						className={cx(
							"min-h-0 flex-1 overflow-y-auto select-text",
							compact
								? "px-3 py-3"
								: cx(
										"py-4 pl-5 duration-[180ms] ease-(--ease-standard) motion-reduce:transition-none lg:transition-[padding-right]",
										effectiveHighlightsOpen ? "inspector-safe-stream" : "pr-5",
									),
						)}
						data-agent-stream=""
					>
						<div ref={contentRef} className={cx("mx-auto flex w-full flex-col", compact ? "gap-2" : "max-w-[780px] gap-2.5")}>
							{thread?.hasMoreBefore && entries.length > 0 && onLoadMore && (
								<div className="flex justify-center">
									<button
										type="button"
										disabled={!connected || loadingMore}
										onClick={() => void handleLoadMore()}
										className={cx(BUTTON.secondary, "inline-flex h-7 items-center gap-1.5 px-3 text-[12px]")}
										data-agent-load-more=""
									>
										{showLoadingMore && <WorkingRing size={11} />}
										<span>{showLoadingMore ? "Loading earlier entries…" : "Load earlier entries"}</span>
									</button>
								</div>
							)}

							<AgentLiveStreamRegion
								key={stableRegionKey}
								streamSource={resolvedStreamSource}
								node={node}
								agentId={agent.agentId}
								surface="agent"
								grouped={grouped}
								hasVisibleEntries={hasVisibleEntries}
								visibleOptimisticPrompts={visibleOptimisticPrompts}
								loadedEntries={thread?.loadedEntries}
								loadingEntries={loadingEntries}
								fallbackStreamingMessages={fallbackStreamingMessages}
								fallbackBashExecutions={fallbackBashExecutions}
								running={running}
								connected={connected}
								compact={compact}
								attaching={attaching}
								emptyMessage={
									runState === "hibernated"
										? "This session is hibernated at 0 MB RAM. Send a prompt below to wake it."
										: "Send a prompt below to start working with this agent."
								}
								pendingWakingLabel="Waking agent…"
								pendingThinkingLabel="Thinking…"
								{...(handleReadEntryAction ? { onReadEntry: handleReadEntryAction } : {})}
								onFork={handleForkEntry}
								onNavigateTree={handleNavigateTreeEntry}
								onStreamMutate={handleStreamMutate}
								pendingRequests={pendingRequests}
								resolvedApprovals={resolvedApprovals}
								{...(thread?.speculativePhase ? { speculativePhase: thread.speculativePhase } : {})}
								lastRollback={effectiveMutationMeta.lastRollback}
								onRespond={handleRespondApproval}
							/>

							{notices.map((n) => (
								<Callout key={n.id} tone={n.tone === "error" ? "red" : undefined} title={n.title}>
									{n.message}
								</Callout>
							))}
						</div>
					</div>
					<JumpToBottomChip visible={isDetached} hasUnread={hasUnread} onClick={() => scrollToBottom()} />
				</div>
				{renderInspector && !compact && (
					<FloatingHighlightsCard
						open={effectiveHighlightsOpen}
						onClose={handleCloseHighlights}
						modeLabel={modeLabel}
						runState={runState}
						contextUsage={agent.contextUsage}
						swarmBoard={thread?.swarmBoard}
						swarmActive={swarmActive}
						onClearSwarmSettled={() => void runCmd({ type: "prompt", message: "/swarm board clear" })}
						subagentsTelemetry={thread?.subagentsTelemetry}
						herderRuns={thread?.herderRuns}
						councils={thread?.councils}
						processes={thread?.processes}
						changedFiles={changedFileItems}
						onSelectChangedFile={onSelectChangedFile}
						onSelectDescendant={setInspectedDescendant}
						{...(onStopTask ? { onStopTask: (target) => onStopTask(agent.agentId, target) } : {})}
						mutationMeta={effectiveMutationMeta}
						{...highlightsHudProps}
						connected={connected}
						className="max-lg:hidden"
					/>
				)}
				{renderInspector && inspectedDescendant && (
					<LiveDescendantInspector
						selection={inspectedDescendant}
						fallbackSubagents={thread?.subagentsTelemetry}
						fallbackHerderRuns={thread?.herderRuns}
						fallbackCouncils={thread?.councils}
						connected={connected}
						onClose={() => setInspectedDescendant(null)}
						{...(onStopTask ? { onStopTask: (target) => onStopTask(agent.agentId, target) } : {})}
					/>
				)}
			</div>
		</>
	);
}

export function AgentThreadView({
	node,
	nodeName,
	home,
	agent,
	thread,
	connected,
	clientRole,
	providers = [],
	filePaths,
	files,
	changedFiles,
	changedFileItems,
	onSelectChangedFile,
	highlightsOpen,
	onOpenHighlights,
	onCloseHighlights,
	onReviewChanges,
	onConnectProvider,
	onAttach,
	onDetach,
	onLoadMore,
	onReadEntry,
	onCommand,
	onPrewarm,
	supportsAtomicConfig = false,
	onRespond,
	onStop,
	onStopTask,
	onArchive,
	onDelete,
	onOpenBrowser,
	onOpenShell,
	surfaceChips,
	onDismissSurfaceChip,
	telemetry,
	serviceTier,
	onChangeServiceTier,
	chatrooms,
	onSelectChatroom,
	streamSource,
	availableCommands,
	mutationMeta,
	compact = false,
	hideHeader = false,
	mountKey,
	storeOwnedOptimistic = false,
}: AgentThreadViewProps) {
	const hudCtx = useHudTelemetry();
	const resolvedStreamSource = useAgentStreamSource(streamSource);
	const agentId = agent?.agentId;
	const agentCwd = agent?.cwd;

	const [commandError, setCommandError] = useState<string>();
	const [modelPrefs, setModelPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [localOptimisticPrompts, setLocalOptimisticPrompts] = useState<OptimisticUserPrompt[]>([]);
	const [draftText, setDraftText] = useState("");
	const [draftImages, setDraftImages] = useState<AgentImage[]>([]);
	const [scrollPinTrigger, setScrollPinTrigger] = useState(0);
	const [loadedFiles, setLoadedFiles] = useState<{ cwd: string; paths: readonly string[] } | null>(null);
	const [loadingFiles, setLoadingFiles] = useState(false);
	const [localHighlightsOpen, setLocalHighlightsOpen] = useState(false);
	const [inspectedDescendant, setInspectedDescendant] = useState<DescendantSelection | null>(null);
	const prevAgentIdRef = useRef(agentId);
	const configSeqRef = useRef(0);

	useEffect(() => {
		if (prevAgentIdRef.current !== agentId) {
			const prevWasSpec = isSpeculativeAgentId(prevAgentIdRef.current);
			prevAgentIdRef.current = agentId;
			if (!prevWasSpec) {
				setCommandError(undefined);
				setLocalOptimisticPrompts([]);
				setDraftText("");
				setDraftImages([]);
				setInspectedDescendant(null);
				setModelPrefs(loadModelPreferences());
			}
		}
	}, [agentId]);

	const streamTarget = useMemo(
		() => (resolvedStreamSource && agentId ? { source: resolvedStreamSource, node, agentId } : null),
		[agentId, node, resolvedStreamSource],
	);

	const normalizedAgentCwd = useMemo(
		() => (agentCwd ? normalizeFileListRoot(agentCwd, home) : ""),
		[agentCwd, home],
	);

	// Lazily load file paths via non-sticky SWR `file-list-cache.ts` (expands `~` via `home`, never poisons on error).
	useEffect(() => {
		if (filePaths !== undefined || !connected || !files || !normalizedAgentCwd) {
			setLoadingFiles(false);
			return;
		}
		let cancelled = false;
		const cached = sharedFileListCache.peek(files, normalizedAgentCwd, { home });
		if (cached) {
			setLoadedFiles({ cwd: normalizedAgentCwd, paths: cached.paths });
			setLoadingFiles(false);
		} else {
			setLoadingFiles(true);
		}
		void loadFilePathsSWR(files, normalizedAgentCwd, {
			home,
			onUpdate: (freshPaths) => {
				if (!cancelled) {
					setLoadedFiles({ cwd: normalizedAgentCwd, paths: freshPaths });
					setLoadingFiles(false);
				}
			},
		}).then((paths) => {
			if (!cancelled) {
				setLoadedFiles({ cwd: normalizedAgentCwd, paths });
				setLoadingFiles(false);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [connected, filePaths, files, home, normalizedAgentCwd]);

	const entries = thread?.entries ?? [];
	const usesStoreOptimistic = thread?.optimisticPrompts !== undefined || storeOwnedOptimistic;
	const activeOptimisticSource = usesStoreOptimistic ? (thread?.optimisticPrompts ?? []) : localOptimisticPrompts;
	const visibleOptimisticPrompts = useMemo(
		() => filterUnmatchedOptimisticPrompts(activeOptimisticSource, agentId, entries),
		[activeOptimisticSource, agentId, entries],
	);
	const resolvedCommands = useMemo(
		() =>
			availableCommands && availableCommands.length > 0
				? availableCommands
				: resolveSlashCommands("agent", thread?.availableCommands ?? thread?.lastKnownCommands),
		[availableCommands, thread?.availableCommands, thread?.lastKnownCommands],
	);
	const recentFilePaths = useMemo(
		() => changedFileItems?.map((item) => item.path),
		[changedFileItems],
	);

	useEffect(() => {
		if (usesStoreOptimistic || localOptimisticPrompts.length === 0) return;
		if (visibleOptimisticPrompts.length < localOptimisticPrompts.length) {
			setLocalOptimisticPrompts(visibleOptimisticPrompts);
		}
	}, [localOptimisticPrompts.length, usesStoreOptimistic, visibleOptimisticPrompts]);

	const runCmd = useCallback(
		async (command: AgentCommand) => {
			if (!agentId) return;
			setCommandError(undefined);
			try {
				await onCommand(agentId, command);
			} catch (failure) {
				setCommandError(failure instanceof Error ? failure.message : String(failure));
			}
		},
		[agentId, onCommand],
	);

	if (!agent) {
		return (
			<div className="flex flex-1 items-center justify-center p-8 text-[13px] text-subtle" data-agent-missing="">
				Agent session is not available on {nodeName}.
			</div>
		);
	}

	const runState = thread?.runState ?? agent.runState;
	const running = runState === "running" || runState === "waiting_approval" || runState === "queued";
	const effectiveMutationMeta = mutationMeta ?? EMPTY_AGENT_MUTATION_META;
	const compacting = Boolean(thread?.compacting || effectiveMutationMeta.compactingSince);
	const displayProvider = agent.provider;
	const displayModelId = agent.model;
	const activeThinking = isThinkingLevel(agent.thinking) ? agent.thinking : undefined;
	const resolvedFilePaths = filePaths ?? (loadedFiles?.cwd === normalizedAgentCwd ? loadedFiles.paths : []);

	const agentHudMeta = agent as AgentInfo & {
		telemetry?: ComposerTelemetryProp;
		serviceTier?: ComposerServiceTierProp;
	};
	const threadHudMeta = thread as
		| (AgentThreadState & {
				telemetry?: ComposerTelemetryProp;
				serviceTier?: ComposerServiceTierProp;
		  })
		| undefined;
	const resolvedTelemetry = telemetry ?? hudCtx?.telemetry ?? threadHudMeta?.telemetry ?? agentHudMeta.telemetry;
	const resolvedServiceTier =
		serviceTier ??
		hudCtx?.serviceTier ??
		(isServiceTier(threadHudMeta?.serviceTier) ? threadHudMeta.serviceTier : undefined) ??
		(isServiceTier(agentHudMeta.serviceTier) ? agentHudMeta.serviceTier : undefined);
	const resolvedOnChangeServiceTier = onChangeServiceTier ?? hudCtx?.onChangeServiceTier;

	const handleSelectModel = (
		nextProvider: string,
		nextModelId: string,
		nextServiceTier?: ServiceTier,
		nextThinking?: AgentThinkingLevel,
	) => {
		const currentTier = resolvedServiceTier ?? "standard";
		const includeTier = nextServiceTier !== undefined && nextServiceTier !== currentTier;
		const includeThinking = Boolean(supportsAtomicConfig && nextThinking !== undefined);
		setModelPrefs((current) =>
			saveLastSelection(
				{
					provider: nextProvider,
					modelId: nextModelId,
					...(includeTier ? { serviceTier: nextServiceTier } : {}),
					...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
				},
				current,
			),
		);
		void runCmd({
			type: "set_model",
			provider: nextProvider,
			modelId: nextModelId,
			...(includeTier ? { serviceTier: nextServiceTier } : {}),
			...(includeThinking ? { thinking: nextThinking } : {}),
		});
		if (!includeThinking && nextThinking !== undefined) {
			void runCmd({ type: "set_thinking_level", level: nextThinking });
		}
	};

	const handleSelectThinking = (level: AgentThinkingLevel) => {
		setModelPrefs((current) => saveLastSelection({ thinking: level }, current));
		void runCmd({ type: "set_thinking_level", level });
	};

	const handleToggleSelfdrive = () => {
		void runCmd({ type: "prompt", message: "/selfdrive" });
	};

	const handleToggleSwarm = (nextEnabled: boolean) => {
		void runCmd({ type: "prompt", message: nextEnabled ? "/swarm on" : "/swarm off" });
	};

	const handleClearSwarmSettled = () => {
		void runCmd({ type: "prompt", message: "/swarm board clear" });
	};

	// Non-blocking follow-up submission: captures prompt into store-owned (or standalone fallback)
	// `optimisticPrompts` at t=0ms, clears the composer, and keeps ComposerDock unlocked across 1–4s wakes.
	const handleComposerSubmit = (payload: ComposerSubmitPayload) => {
		const rawDraft = draftText;
		const prevImages = [...draftImages];
		const attachedImages = payload.images.length > 0 ? payload.images : undefined;
		const command: AgentCommand = running
			? { type: payload.delivery, message: payload.message, ...(attachedImages ? { images: attachedImages } : {}) }
			: { type: "prompt", message: payload.message, ...(attachedImages ? { images: attachedImages } : {}) };
		const isSlashCommand = payload.message.trim().startsWith("/");
		const localOptId = !usesStoreOptimistic && !isSlashCommand ? `opt-${Date.now()}-${++configSeqRef.current}` : undefined;
		if (localOptId) {
			setLocalOptimisticPrompts((prev) => [
				...prev,
				{
					id: localOptId,
					agentId: agent.agentId,
					text: payload.message,
					imageCount: payload.images.length,
					baselineLastEntryId: entries.at(-1)?.id ?? null,
					waking: runState === "hibernated" || runState === "interrupted" || runState === "queued",
					settled: false,
				},
			]);
		}
		if (!isSlashCommand) {
			setScrollPinTrigger((n) => n + 1);
		}
		setDraftText("");
		setDraftImages([]);
		setCommandError(undefined);

		void onCommand(agent.agentId, command)
			.then(() => {
				if (localOptId) {
					setLocalOptimisticPrompts((prev) => prev.map((item) => (item.id === localOptId ? { ...item, settled: true } : item)));
				}
			})
			.catch((failure) => {
				if (localOptId) {
					setLocalOptimisticPrompts((prev) => prev.filter((item) => item.id !== localOptId));
				}
				setDraftText((cur) => (cur === "" ? rawDraft : cur));
				if (prevImages.length > 0) {
					setDraftImages((cur) => (cur.length === 0 ? prevImages : cur));
				}
				setCommandError(failure instanceof Error ? failure.message : String(failure));
			});
	};

	const effectiveHighlightsOpen = highlightsOpen ?? localHighlightsOpen;
	const handleOpenHighlights = onOpenHighlights ?? (() => setLocalHighlightsOpen(true));
	const handleCloseHighlights = onCloseHighlights ?? (() => setLocalHighlightsOpen(false));
	const swarmActive = Boolean(agent.sessionModes?.some((m) => m.trim().toLowerCase() === "swarm"));
	const resolvedChatrooms =
		chatrooms ??
		hudCtx?.chatrooms ??
		(resolvedTelemetry && typeof resolvedTelemetry === "object" && "chatrooms" in resolvedTelemetry
			? (resolvedTelemetry as { chatrooms?: HighlightsChatroomsProp }).chatrooms
			: undefined);
	const resolvedOnSelectChatroom = onSelectChatroom ?? hudCtx?.onSelectChatroom;
	const highlightsHudProps = {
		...(resolvedChatrooms !== undefined ? { chatrooms: resolvedChatrooms } : {}),
		...(resolvedOnSelectChatroom ? { onSelectChatroom: resolvedOnSelectChatroom } : {}),
	} as unknown as Partial<FloatingHighlightsCardProps>;

	const composerHudProps = {
		...(resolvedTelemetry !== undefined ? { telemetry: resolvedTelemetry } : {}),
		...(resolvedServiceTier !== undefined ? { serviceTier: resolvedServiceTier } : {}),
		...(resolvedOnChangeServiceTier ? { onChangeServiceTier: resolvedOnChangeServiceTier } : {}),
	} as unknown as Partial<ComposerDockProps>;

	return (
		<AgentStreamTargetProvider value={streamTarget}>
		<div
			className="flex min-h-0 min-w-0 flex-1 bg-[var(--ws-inset,var(--color-page))] text-ink"
			data-agent-thread={agent.agentId}
			data-agent-status={runState}
			aria-label={agentLabel(agent)}
		>
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">
				<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
					<AgentThreadTranscriptBody
						node={node}
						nodeName={nodeName}
						home={home}
						agent={agent}
						thread={thread}
						connected={connected}
						changedFileItems={changedFileItems}
						onSelectChangedFile={onSelectChangedFile}
						highlightsOpen={effectiveHighlightsOpen}
						onCloseHighlights={handleCloseHighlights}
						onAttach={onAttach}
						onDetach={onDetach}
						onLoadMore={onLoadMore}
						onReadEntry={onReadEntry}
						onCommand={onCommand}
						onRespond={onRespond}
						onStop={onStop}
						onStopTask={onStopTask}
						onArchive={onArchive}
						onDelete={onDelete}
						onOpenBrowser={onOpenBrowser}
						onOpenShell={onOpenShell}
						chatrooms={chatrooms}
						onSelectChatroom={onSelectChatroom}
						telemetry={resolvedTelemetry}
						streamSource={streamSource}
						mutationMeta={effectiveMutationMeta}
						visibleOptimisticPrompts={visibleOptimisticPrompts}
						scrollPinTrigger={scrollPinTrigger}
						{...(mountKey ? { mountKey } : {})}
						compact={compact}
						hideHeader={hideHeader}
						renderInspector={false}
						onCommandError={setCommandError}
					/>
					{!compact && (
						<FloatingHighlightsCard
							open={effectiveHighlightsOpen}
							onClose={handleCloseHighlights}
							swarmBoard={thread?.swarmBoard}
							swarmActive={swarmActive}
							onClearSwarmSettled={handleClearSwarmSettled}
							subagentsTelemetry={thread?.subagentsTelemetry}
							herderRuns={thread?.herderRuns}
							councils={thread?.councils}
							processes={thread?.processes}
							changedFiles={changedFileItems}
							onSelectChangedFile={onSelectChangedFile}
							onSelectDescendant={setInspectedDescendant}
							{...(onStopTask ? { onStopTask: (target) => onStopTask(agent.agentId, target) } : {})}
							mutationMeta={effectiveMutationMeta}
							{...highlightsHudProps}
							connected={connected}
							className="max-lg:hidden"
						/>
					)}
				</div>

				<div className={cx("shrink-0 bg-[var(--ws-inset,var(--color-page))]", compact ? "px-3 pt-1.5 pb-3" : "px-5 pt-2 pb-4")}>
					{commandError && (
						<div className={cx("mx-auto mb-1.5 w-full px-1", !compact && "max-w-[780px]")}>
							<p role="alert" className="text-[12px] text-red" data-agent-command-error="">
								{commandError}
							</p>
						</div>
					)}
					<ComposerDock
						value={draftText}
						onValueChange={setDraftText}
						images={draftImages}
						onImagesChange={setDraftImages}
						providers={providers}
						provider={displayProvider}
						modelId={displayModelId}
						onSelectModel={handleSelectModel}
						supportsAtomicConfig={supportsAtomicConfig}
						canManageProviders={clientRole === "admin"}
						onConnectProvider={onConnectProvider}
						thinking={activeThinking}
						onThinkingChange={handleSelectThinking}
						sessionModes={agent.sessionModes}
						onToggleSelfdrive={handleToggleSelfdrive}
						onToggleSwarm={handleToggleSwarm}
						swarmBoard={thread?.swarmBoard}
						onOpenSwarmBoard={compact ? undefined : handleOpenHighlights}
						contextUsage={agent.contextUsage}
						onCompact={() => void runCmd({ type: "compact" })}
						compacting={compacting}
						mutationMeta={effectiveMutationMeta}
						changedFiles={compact || effectiveHighlightsOpen ? undefined : changedFiles}
						onReviewChanges={onReviewChanges}
						{...(surfaceChips ? { surfaceChips } : {})}
						{...(onDismissSurfaceChip ? { onDismissSurfaceChip } : {})}
						filePaths={resolvedFilePaths}
						{...(recentFilePaths && recentFilePaths.length > 0 ? { recentFilePaths } : {})}
						filePathsLoading={loadingFiles}
						availableCommands={resolvedCommands}
						slashCommandKind="agent"
						running={running}
						disabled={!connected}
						onSubmit={handleComposerSubmit}
						onAbort={() => void runCmd({ type: "abort" })}
						{...(onPrewarm ? { onPrewarm: () => onPrewarm(agent.agentId) } : {})}
						canPrewarm={
							connected &&
							!isSpeculativeAgentId(agent.agentId) &&
							!agent.archived &&
							runState === "hibernated" &&
							Boolean(onPrewarm)
						}
						prewarmScopeKey={agent.agentId}
						modelPreferences={modelPrefs}
						onModelPreferencesChange={setModelPrefs}
						compact={compact}
						{...composerHudProps}
						{...(compact ? { className: "max-w-none" } : {})}
					/>
				</div>
			</div>

			{inspectedDescendant && (
				<LiveDescendantInspector
					selection={inspectedDescendant}
					fallbackSubagents={thread?.subagentsTelemetry}
					fallbackHerderRuns={thread?.herderRuns}
					fallbackCouncils={thread?.councils}
					connected={connected}
					onClose={() => setInspectedDescendant(null)}
					{...(onStopTask ? { onStopTask: (target) => onStopTask(agent.agentId, target) } : {})}
				/>
			)}
		</div>
		</AgentStreamTargetProvider>
	);
}
