import {
	elementScroll,
	measureElement as defaultMeasureElement,
	observeElementOffset as defaultObserveElementOffset,
	useVirtualizer,
} from "@tanstack/react-virtual";
import { ArrowDown, Ellipsis, GitBranch, GitFork } from "lucide-react";
import { memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { CodeDiffViewer } from "../../components/CodeDiffViewer";
import { Icon, UI_ICON_STROKE } from "../../components/icons";
import { KeycapGroup } from "../../components/Keycap";
import { Markdown, MarkdownFileResolverContext } from "../../components/Markdown";
import { StreamingMarkdown } from "../../components/StreamingMarkdown";
import { BUTTON, Callout, cx, Pill } from "../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../components/ui-shadcn/dropdown-menu";
import { useCopyFeedback } from "../../lib/clipboard";
import { formatCount } from "../../lib/format";
import { classifyImageContent } from "../../lib/safe-image";
import { formatSpan } from "../../trace/format";
import { NodeRequestError } from "../channel";
import { tip } from "../chrome/Tooltips";
import {
	agentLabel, homePath, isSpawningPhase, reconcileOptimisticPromptsWithEntries,
	type AgentThreadState, type OptimisticUserPrompt, type SpawnPhase, type StreamingBashState, type StreamingMessageState,
} from "../client";
import {
	sanitize, type AgentAttachEntry, type AgentCommand, type AgentContextCategory, type AgentContextDetailsResult, type AgentImage, type AgentInfo, type AgentOrchestrationCommand, type AgentRunState,
	type AgentSignal, type AgentStopTaskResult, type AgentThinkingLevel, type AgentUIResponse, type ClientRole, type OrchestrationStateSnapshot,
	type OversizedSessionEntryStub, type PendingAgentUIRequest, type ServiceTier, type SessionEntryRecord, type StopTaskTarget, type TerminalInfo,
} from "../contract";
import { loadFilePathsSWR } from "../file-list-cache";
import type { NodeFiles } from "../files";
import { EMPTY_AGENT_MUTATION_META, type AgentMutationMeta, type ResolvedApprovalRecord } from "../optimistic-ledger";
import { AgentStreamTargetProvider, useAgentStream, useAgentStreamSource, useAgentThread, useOptionalTargetAgentStream, type AgentStreamSource } from "./AgentStreamContext";
import { AskUserCard } from "./AskUserCard";
import { ComposerAlertBanner, ComposerDock, type ComposerDockHandle, type ComposerDockProps, type ComposerSubmitPayload, type HarnessSlashCommand } from "./ComposerDock";
import { FloatingHighlightsCard, type FloatingHighlightsCardProps, type FloatingHighlightsChangedFile, type FloatingHighlightsTerminalItem } from "./FloatingHighlightsCard";
import { ContextDetailsDialog } from "./hud/ContextDetailsDialog";
import { isThinkingLevel, saveLastSelection, type HarnessModelProvider } from "./modelPreferences";
import { OrchestrationInspector } from "./OrchestrationInspector";
import { parseOrchestrationView, resolveLiveOrchestrationSelection, type OrchestrationSelection } from "./orchestration";
import { extractRunReceipt, type RunReceipt, RunReceiptBar } from "./RunTimeline";
import { agentMark, StatusGlyph, WorkingRing } from "./status";
import type { SurfaceContextChip } from "./surfaceContext";
import {
	errorMessage, isAgentRunningState, LoadEarlierEntriesButton, useAgentThreadController, useAttachLifecycle,
	useResolvedAgentHud, useTranscriptEntryLoaders, useTranscriptScrollSync, useWorkspaceFileResolver,
	type AgentThreadController, type ComposerServiceTierProp, type ComposerTelemetryProp, type HighlightsChatroomsProp,
} from "./threadCanvasHooks";
import { asRecord, contentImages, contentText } from "../../session/timeline";
import { useDelayedPending } from "./useDelayedPending";
import {
	collectWorklogKeys, groupTranscriptEntries, hasVisibleTranscriptItems, StreamingBashBlock, StreamingThinkingBlock, WorklogGroupView,
	type ApprovalResolutionItem, type AssistantProseItem, type TranscriptGroupItem, type WorklogBlock, type WorklogLiveActivity,
} from "./WorklogGroup";

export interface AgentThreadDraftControls {
	restoreDraft: (text: string) => void;
	setError: (message: string | undefined) => void;
	focusInput: () => void;
}

export interface AgentThreadDraftConfig {
	content: ReactNode;
	provider?: string;
	modelId?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
	responseLanguage?: string;
	sending?: boolean;
	optimisticPrompt?: { id: string; text: string } | null;
	onConsumeOptimisticPrompt?: () => void;
	onSelectModel?: (provider: string, modelId: string, serviceTier?: ServiceTier, thinking?: AgentThinkingLevel) => void;
	onThinkingChange?: (level: AgentThinkingLevel) => void;
	onChangeServiceTier?: (tier: ServiceTier) => void | Promise<void>;
	onChangeResponseLanguage?: (language: string | undefined) => void;
	onSubmit?: (payload: ComposerSubmitPayload, controls: AgentThreadDraftControls) => void | Promise<void>;
}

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
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	projectTerminals?: readonly FloatingHighlightsTerminalItem[];
	onSelectTerminal?: (terminalId: string) => void;
	onNewProjectTerminal?: () => void;
	onKillTerminal?: (terminal: TerminalInfo) => void;
	onRestartTerminal?: (terminal: TerminalInfo) => void;
	onSelectChangedFile?: (path: string) => void;
	highlightsOpen?: boolean;
	onOpenHighlights?: () => void;
	onCloseHighlights?: () => void;
	onConnectProvider?: (providerId?: string) => void;
	onAttach: (agentId: string) => void;
	onDetach: (agentId: string) => void;
	onLoadMore?: (agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onReadContextDetails?: (agentId: string, category: AgentContextCategory) => Promise<AgentContextDetailsResult>;
	onCommand: (agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarm?: (agentId: string) => void;
	onRespond: (agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop: (agentId: string, signal?: AgentSignal) => Promise<void>;
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onArchive?: (agentId: string, archived: boolean) => Promise<void>;
	onDelete?: (agent: AgentInfo) => void;
	onOpenBrowser?: (agentId: string) => void;
	onOpenShell?: () => void;
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	onConsumeSurfaceChips?: (chips: readonly SurfaceContextChip[]) => void;
	onSelectSurfaceChip?: (chip: SurfaceContextChip) => void;
	telemetry?: ComposerTelemetryProp;
	serviceTier?: ComposerServiceTierProp;
	onChangeServiceTier?: (tier: ComposerServiceTierProp) => void | Promise<void>;
	chatrooms?: HighlightsChatroomsProp;
	onSelectChatroom?: (room: string) => void;
	streamSource?: AgentStreamSource | null;
	availableCommands?: readonly HarnessSlashCommand[];
	learnedCommands?: readonly HarnessSlashCommand[];
	mutationMeta?: AgentMutationMeta;
	surface?: "agent" | "conversation";
	header?: ReactNode;
	draft?: AgentThreadDraftConfig;
	toolsBar?: ReactNode;
	composerDisabled?: boolean;
	composerPlaceholder?: string;
	composerError?: string;
	onDismissComposerError?: () => void;
	composerClassName?: string;
	compact?: boolean;
	hideHeader?: boolean;
	mountKey?: string;
	storeOwnedOptimistic?: boolean;
}

export function loadFilePathsCached(files: NodeFiles, root: string, home?: string): Promise<string[]> {
	return loadFilePathsSWR(files, root, home ? { home } : undefined);
}

const isOversizedStub = (entry: AgentAttachEntry): entry is OversizedSessionEntryStub => "oversized" in entry && entry.oversized === true;
const formatBytes = (size: number) =>
	size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / (1024 * 1024)).toFixed(2)} MiB`;

const APPROVAL_BTN_PRESS =
	"transition-[background-color,border-color,color,scale] duration-(--dur-press) ease-(--ease-out-cubic) active:scale-[var(--scale-press)] motion-reduce:transition-none";
const APPROVAL_INPUT_CLASS =
	"h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[13px] text-ink outline-none focus:border-accent";
const HEADER_ACTION_BTN = "inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[12px] ws-ghost disabled:opacity-45";

function ApprovalOutcomeGlyph({ tone, animate = true }: { tone: ResolvedApprovalRecord["outcomeTone"]; animate?: boolean }) {
	const stroke = tone === "positive" ? "var(--color-green-glyph)" : tone === "negative" ? "var(--color-red-glyph)" : "var(--color-subtle)";
	return (
		<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke={stroke} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
			{tone === "positive" ? (
				<path className={animate ? "pika-approval-check" : undefined} d="M3.2 8.4 6.5 11.6 12.8 4.6" />
			) : tone === "negative" ? (
				<path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
			) : (
				<path d="M4 8h8" />
			)}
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

export const SettledApprovalRow = memo(function SettledApprovalRow({
	tone, decisionLabel, title, summary, note, syncing = false, animateCheck = true, className,
}: SettledApprovalRowProps) {
	return (
		<div role="status" className={cx("flex min-h-[32px] items-center gap-2 px-2.5 py-1.5 text-[12px] leading-[1.35]", className)} data-approval-settled-row="" data-approval-tone={tone}>
			<ApprovalOutcomeGlyph tone={tone} animate={animateCheck} />
			<span className="shrink-0 font-medium text-ink" data-approval-decision="">{decisionLabel}</span>
			<span className="shrink-0 text-subtle" aria-hidden="true">·</span>
			<span className="min-w-0 truncate text-muted" data-approval-title="">{title}</span>
			{summary && summary !== title && <span className="hidden min-w-0 truncate font-mono text-[11px] text-subtle sm:inline" data-approval-summary="">{summary}</span>}
			{note && <span className="min-w-0 truncate text-[11px] italic text-subtle" data-approval-note="">“{note}”</span>}
			{syncing && <span className="ml-auto shrink-0 text-[11px] text-subtle" data-approval-syncing="">Syncing…</span>}
		</div>
	);
});

export interface ApprovalCardProps {
	agentId: string;
	request?: PendingAgentUIRequest;
	resolved?: ResolvedApprovalRecord;
	entryId?: string;
	persisted?: boolean;
	rollbackError?: string;
	onRespond?: (requestId: string, response: AgentUIResponse) => Promise<void>;
}

interface ApprovalChoiceSpec {
	label: ReactNode;
	dataAttr: string;
	dataValue?: string;
	response?: AgentUIResponse;
	variant?: "primary" | "secondary" | "quiet";
	danger?: boolean;
	type?: "button" | "submit";
	height?: "h-7" | "h-8";
}

function approvalHeaderLabel(req: PendingAgentUIRequest): string {
	if (req.method === "diff_review") return "Diff Review";
	if (req.method === "findings_picker") return "Findings";
	if (req.method === "herder_review") return `Herder${req.payload.kind ? ` · ${req.payload.kind}` : ""}`;
	if (req.method === "ask_user") return "Question";
	if (req.method === "confirm") return "Approval";
	if (req.method === "select") return "Select";
	if (req.method === "input") return "Input";
	return "Editor";
}

function isSafetyApprovalMethod(method: PendingAgentUIRequest["method"]): boolean {
	return method === "confirm" || method === "diff_review" || method === "herder_review";
}

export function ApprovalCard({ agentId, request, resolved, entryId, persisted = false, rollbackError, onRespond }: ApprovalCardProps) {
	const effectiveRequest = request ?? resolved?.pendingSnapshot;
	const requestId = request?.id ?? resolved?.requestId ?? "";
	const method = effectiveRequest?.method ?? resolved?.method ?? "confirm";
	const prefill = effectiveRequest?.method === "editor" ? (effectiveRequest.prefill ?? "") : undefined;

	const [inputValue, setInputValue] = useState(prefill ?? "");
	const [note, setNote] = useState("");
	const [selectedFindings, setSelectedFindings] = useState<string[]>(() =>
		effectiveRequest?.method === "findings_picker" ? effectiveRequest.payload.findings.filter((f) => f.recommended !== false).map((f) => f.id) : [],
	);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string>();
	const [rollbackNudge, setRollbackNudge] = useState(false);
	const dirtyRef = useRef(false);

	useEffect(() => {
		if (effectiveRequest?.method === "editor" && !dirtyRef.current) setInputValue(prefill ?? "");
	}, [effectiveRequest?.method, prefill]);

	const isResolved = resolved !== undefined;
	const isInFlight = resolved?.phase === "in_flight";
	const showSyncing = useDelayedPending(isInFlight, { showDelayMs: 350, minHoldMs: 300 });
	const busy = submitting || isInFlight;
	const displayError = !isResolved ? (error ?? rollbackError) : undefined;
	const notePayload = note.trim() ? { note: note.trim() } : {};

	const submit = async (response: AgentUIResponse) => {
		if (!onRespond || !requestId || busy) return;
		setSubmitting(true);
		setError(undefined);
		setRollbackNudge(false);
		try {
			await onRespond(requestId, response);
		} catch (failure) {
			if (!(failure instanceof NodeRequestError && failure.code === "not_found")) {
				setError(errorMessage(failure));
				setRollbackNudge(true);
			}
		} finally {
			setSubmitting(false);
		}
	};

	const renderButton = (spec: ApprovalChoiceSpec, key?: string) => (
		<button
			key={key ?? `${spec.dataAttr}:${spec.dataValue ?? ""}`}
			type={spec.type ?? "button"}
			disabled={busy}
			onClick={spec.response ? () => void submit(spec.response!) : undefined}
			className={cx(BUTTON[spec.variant ?? "secondary"], spec.height ?? "h-7", "text-[12px]", spec.danger && "text-red", APPROVAL_BTN_PRESS)}
			{...{ [spec.dataAttr]: spec.dataValue ?? "" }}
		>
			{spec.label}
		</button>
	);

	const renderActions = (choices: readonly ApprovalChoiceSpec[], rowClass = "flex flex-wrap gap-2", cancelHeight: "h-7" | "h-8" = "h-7") => (
		<div className={rowClass}>
			{choices.map((spec, idx) => renderButton(spec, `${spec.dataAttr}:${spec.dataValue ?? idx}`))}
			{renderButton({ label: "Cancel", dataAttr: "data-approval-cancel", response: { cancelled: true }, variant: "quiet", height: cancelHeight })}
		</div>
	);

	const renderNoteInput = (placeholder: string, ariaLabel: string, dataAttr: string) => (
		<input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder={placeholder} disabled={busy} aria-label={ariaLabel} className={APPROVAL_INPUT_CLASS} {...{ [dataAttr]: "" }} />
	);

	const handleValueChange = (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { dirtyRef.current = true; setInputValue(event.target.value); };
	const handleValueSubmit = (event: FormEvent) => { event.preventDefault(); void submit({ value: inputValue }); };

	const renderBody = (req: PendingAgentUIRequest): ReactNode => {
		switch (req.method) {
			case "diff_review":
				return (
					<div
						className="flex flex-col"
						data-card-diff-review=""
						onKeyDown={(event) => {
							if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === "Enter") {
								event.preventDefault();
								void submit({ choice: "apply", ...notePayload });
							}
						}}
					>
						{req.payload.lintError && (
							<div className="border-b border-red/25 bg-red-soft px-3.5 py-2 text-[12px] text-red">
								{req.payload.lintError}
							</div>
						)}
						<CodeDiffViewer
							seamless
							path={req.payload.path}
							before={req.payload.before}
							after={req.payload.after}
							patch={req.payload.diff}
							isNewFile={req.payload.existed === false}
							badges={
								<>
									{req.payload.tool && <Pill>{req.payload.tool}</Pill>}
									{req.payload.existed === false && <Pill tone="green">new file</Pill>}
								</>
							}
							maxHeight="26rem"
						/>
						{displayError && (
							<div role="alert" className="border-t border-red/25 bg-red-soft px-3.5 py-2 text-[12px] text-red" data-approval-error="">
								{displayError}
							</div>
						)}
						<div className="space-y-2 border-t border-line bg-sidebar/45 px-3.5 py-2.5">
							<input
								type="text"
								value={note}
								onChange={(e) => setNote(e.target.value)}
								placeholder="Optional review note…"
								disabled={busy}
								aria-label="Diff review note"
								data-diff-review-note=""
								className="h-8 w-full rounded-[6px] border border-line bg-page px-2.5 text-[12px] text-ink outline-none transition-colors placeholder:text-subtle focus:border-blue disabled:opacity-50"
							/>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<button
									type="button"
									disabled={busy}
									onClick={() => void submit({ cancelled: true })}
									data-approval-cancel=""
									className={cx("inline-flex h-7 cursor-pointer items-center rounded-[6px] px-2 text-[12px] text-subtle transition-colors hover:bg-hover hover:text-ink disabled:opacity-45", APPROVAL_BTN_PRESS)}
								>
									Cancel
								</button>
								<div className="flex flex-wrap items-center gap-1.5">
									<button
										type="button"
										disabled={busy}
										onClick={() => void submit({ choice: "reject", ...notePayload })}
										data-diff-reject=""
										className={cx("inline-flex h-7 cursor-pointer items-center rounded-[6px] px-2.5 text-[12px] font-medium text-red transition-colors hover:bg-red-soft disabled:opacity-45", APPROVAL_BTN_PRESS)}
									>
										Reject
									</button>
									<button
										type="button"
										disabled={busy}
										onClick={() => void submit({ choice: "approve", ...notePayload })}
										data-diff-approve=""
										className={cx("inline-flex h-7 cursor-pointer items-center rounded-[6px] bg-soft px-2.5 text-[12px] font-medium text-ink transition-colors hover:bg-hover disabled:opacity-45", APPROVAL_BTN_PRESS)}
									>
										Approve
									</button>
									<button
										type="button"
										disabled={busy}
										onClick={() => void submit({ choice: "apply", ...notePayload })}
										data-diff-apply=""
										className={cx("inline-flex h-7 cursor-pointer items-center gap-2 rounded-[6px] bg-ink pl-3 pr-2 text-[12px] font-medium text-page transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40", APPROVAL_BTN_PRESS)}
									>
										<span>Apply</span>
										<span className="hidden sm:inline-flex" data-diff-apply-keys="">
											<KeycapGroup tone="solid" keys={["cmd", "enter"]} />
										</span>
									</button>
								</div>
							</div>
						</div>
					</div>
				);

			case "findings_picker":
				return (
					<div className="space-y-2.5" data-card-findings-picker="">
						{req.payload.title && req.payload.title !== req.title && <p className="text-[12px] text-muted">{req.payload.title}</p>}
						<ul className="max-h-72 space-y-1.5 overflow-y-auto">
							{req.payload.findings.map((finding) => {
								const checked = selectedFindings.includes(finding.id);
								return (
									<li
										key={finding.id}
										className={cx(
											"rounded-[6px] border px-3 py-2 transition-colors",
											checked ? "border-blue/60 bg-blue/5" : "border-line bg-page hover:border-line-strong hover:bg-sidebar/55",
										)}
									>
										<label className="flex cursor-pointer items-start gap-2.5">
											<input
												type="checkbox"
												checked={checked}
												disabled={busy}
												onChange={() => setSelectedFindings((prev) => (prev.includes(finding.id) ? prev.filter((id) => id !== finding.id) : [...prev, finding.id]))}
												className="mt-0.5 size-3.5 accent-blue"
												data-finding-checkbox={finding.id}
											/>
											<span className="min-w-0 flex-1">
												<span className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-ink">
													<span>{finding.title}</span>
													{finding.recommended && (
														<span className="rounded-[4px] bg-green-soft px-1.5 py-px font-sans text-[11px] font-medium text-green">
															Recommended
														</span>
													)}
													{finding.kind && <span className="rounded-[4px] bg-code px-1.5 py-px font-mono text-[11px] text-muted">{finding.kind}</span>}
													{finding.effort && <span className="rounded-[4px] bg-code px-1.5 py-px font-mono text-[11px] text-muted">effort: {finding.effort}</span>}
													{finding.risk && (
														<span className={cx("rounded-[4px] px-1.5 py-px font-mono text-[11px]", finding.risk === "high" ? "bg-red-soft text-red" : "bg-code text-muted")}>
															risk: {finding.risk}
														</span>
													)}
												</span>
												<p className="mt-0.5 text-[12px] leading-[1.45] text-muted">{finding.summary}</p>
												{finding.evidence && <p className="mt-0.5 font-mono text-[11px] text-subtle">{finding.evidence}</p>}
											</span>
										</label>
									</li>
								);
							})}
						</ul>
						{renderNoteInput("Optional instructions for selected findings…", "Findings picker note", "data-findings-note")}
						{renderActions([
							{ label: `Apply Selected (${selectedFindings.length})`, dataAttr: "data-findings-submit", response: { selected: selectedFindings, ...notePayload }, variant: "primary" },
						])}
					</div>
				);

			case "herder_review":
				return (
					<div className="space-y-2.5" data-card-herder-review="">
						{(req.payload.markdown || req.payload.body || req.payload.summary) && (
							<div className="max-h-72 overflow-y-auto rounded-[4px] border border-line bg-page p-3 text-[13px]">
								<Markdown text={req.payload.markdown ?? req.payload.body ?? req.payload.summary ?? ""} />
							</div>
						)}
						{req.payload.footerNote && <p className="text-[11px] text-subtle">{req.payload.footerNote}</p>}
						{req.payload.allowNote !== false && renderNoteInput("Optional feedback or revision note…", "Herder review note", "data-herder-review-note")}
						{renderActions([
							{ label: "Approve", dataAttr: "data-herder-approve", response: { choice: "approve", ...notePayload }, variant: "primary" },
							{ label: "Reject", dataAttr: "data-herder-reject", response: { choice: "reject", ...notePayload }, danger: true },
						])}
					</div>
				);

			case "confirm":
				return (
					<>
						{req.message && <p className="whitespace-pre-wrap text-[13px] text-muted">{req.message}</p>}
						{renderActions([
							{ label: "Approve", dataAttr: "data-approval-approve", response: { confirmed: true }, variant: "primary" },
							{ label: "Deny", dataAttr: "data-approval-deny", response: { confirmed: false } },
						], req.message ? "mt-2.5 flex flex-wrap gap-2" : "flex flex-wrap gap-2")}
					</>
				);

			case "select":
				return renderActions(
					req.options.map((opt) => ({ label: opt, dataAttr: "data-approval-option", dataValue: opt, response: { value: opt } })),
					"flex flex-wrap gap-1.5",
				);

			case "input":
				return (
					<form className="flex items-center gap-2" onSubmit={handleValueSubmit}>
						<input
							type="text"
							value={inputValue}
							placeholder={req.placeholder ?? "Enter response…"}
							disabled={busy}
							onChange={handleValueChange}
							className="h-8 min-w-0 flex-1 rounded-[4px] border border-line-strong bg-page px-2.5 text-[13px] text-ink outline-none focus:border-accent"
							data-approval-input=""
						/>
						{renderButton({ label: "Submit", dataAttr: "data-approval-submit", variant: "primary", type: "submit", height: "h-8" })}
						{renderButton({ label: "Cancel", dataAttr: "data-approval-cancel", response: { cancelled: true }, variant: "quiet", height: "h-8" })}
					</form>
				);

			case "editor":
				return (
					<form className="space-y-2" onSubmit={handleValueSubmit}>
						<textarea
							value={inputValue}
							disabled={busy}
							rows={4}
							onChange={handleValueChange}
							className="w-full rounded-[4px] border border-line-strong bg-page p-2 font-mono text-[12px] text-ink outline-none focus:border-accent"
							data-approval-editor=""
						/>
						{renderActions([{ label: "Submit", dataAttr: "data-approval-submit", variant: "primary", type: "submit" }], "flex gap-2")}
					</form>
				);

			case "ask_user":
				return null;
		}
	};

	const isSafetyApproval = isSafetyApprovalMethod(method);

	return (
		<div
			className={cx(
				"relative overflow-hidden transition-[background-color,border-color,border-radius] duration-(--dur-panel) ease-(--ease-out-quint) motion-reduce:transition-none",
				isResolved
					? "rounded-[4px] border border-line bg-soft"
					: isSafetyApproval
						? "rounded-[6px] border border-yellow-glyph/50 bg-page"
						: "rounded-[6px] border border-line-strong bg-page",
				!isResolved && rollbackNudge && displayError && "pika-rollback-nudge",
			)}
			data-agent-approval={requestId}
			data-agent-id={agentId}
			data-approval-method={method}
			data-approval-phase={resolved ? resolved.phase : "pending"}
			{...(entryId ? { "data-entry-id": entryId } : {})}
		>
			{isInFlight && showSyncing && <span aria-hidden="true" data-approval-syncing-hairline="" className="pika-hairline-sweep pointer-events-none absolute inset-x-0 top-0 h-[1.5px]" />}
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
					isResolved ? "pointer-events-none grid-rows-[0fr] opacity-0 duration-(--dur-panel)" : "grid-rows-[1fr] opacity-100 duration-[200ms]",
				)}
				aria-hidden={isResolved || undefined}
				data-approval-body-collapse={isResolved ? "collapsed" : "expanded"}
			>
				<div className="overflow-hidden">
					{effectiveRequest &&
						(effectiveRequest.method === "ask_user" ? (
							<AskUserCard
								requestId={requestId}
								title={effectiveRequest.title}
								payload={effectiveRequest.payload}
								busy={busy}
								error={displayError}
								onSubmit={(response) => void submit(response)}
								onDismiss={() => void submit({ cancelled: true })}
							/>
						) : (
							<div className="flex flex-col">
								<div className="flex min-h-[34px] items-center justify-between gap-2 border-b border-line bg-sidebar/70 px-3.5 py-1.5">
									<div className="flex min-w-0 items-center gap-2">
										<span
											className={cx("size-1.5 shrink-0 rounded-full", isSafetyApproval ? "bg-yellow-glyph" : "bg-blue")}
											aria-hidden="true"
										/>
										<h3 className="truncate text-[13px] font-semibold tracking-[-0.01em] text-ink">
											{effectiveRequest.title || "Agent request"}
										</h3>
										<span
											className={cx(
												"shrink-0 rounded-[4px] px-1.5 py-px font-sans text-[11px] font-medium",
												isSafetyApproval ? "bg-yellow/15 text-yellow" : "bg-code text-muted",
											)}
										>
											{approvalHeaderLabel(effectiveRequest)}
										</span>
									</div>
									<span className="shrink-0 font-mono text-[11px] text-subtle/80">{effectiveRequest.id}</span>
								</div>
								{effectiveRequest.method === "diff_review" ? (
									renderBody(effectiveRequest)
								) : (
									<div className="bg-page px-3.5 py-3">
										{renderBody(effectiveRequest)}
										{displayError && (
											<div role="alert" className="mt-2.5 rounded-[4px] border border-red/30 bg-red-soft px-2.5 py-1.5 text-[12px] text-red" data-approval-error="">
												{displayError}
											</div>
										)}
									</div>
								)}
							</div>
						))}
				</div>
			</div>
		</div>
	);
}

function EntryActionBar({
	entryId, copyTextValue, connected, onFork, onNavigateTree, className,
}: {
	entryId: string; copyTextValue?: string; connected: boolean; onFork: (entryId: string) => void; onNavigateTree: (targetId: string) => void; className?: string;
}) {
	const { copied, copy } = useCopyFeedback();
	return (
		<div className={cx("flex items-center gap-0.5 opacity-0 transition-opacity duration-(--dur-micro) ease-(--ease-standard) group-hover/entry:opacity-100 focus-within:opacity-100 motion-reduce:transition-none", className)}>
			{copyTextValue && (
				<button
					type="button"
					onClick={() => void copy(copyTextValue)}
					aria-label={copied ? "Copied response" : "Copy response"}
					{...tip(copied ? "Copied" : "Copy response")}
					className={cx("inline-flex size-6 cursor-pointer items-center justify-center rounded-[5px] transition-colors hover:bg-hover", copied ? "text-green" : "text-muted hover:text-ink")}
					data-entry-copy={entryId}
				>
					<Icon name={copied ? "check" : "copy"} size={13} />
				</button>
			)}
			<button
				type="button"
				disabled={!connected}
				onClick={() => onFork(entryId)}
				aria-label="Fork from checkpoint"
				{...tip("Fork from checkpoint")}
				className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-35"
				data-entry-fork={entryId}
			>
				<GitFork size={13} strokeWidth={1.55} absoluteStrokeWidth aria-hidden="true" />
			</button>
			<button
				type="button"
				disabled={!connected}
				onClick={() => onNavigateTree(entryId)}
				aria-label="Navigate branch tree"
				{...tip("Navigate branch tree")}
				className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-muted transition-colors hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-35"
				data-entry-navigate={entryId}
			>
				<GitBranch size={13} strokeWidth={1.55} absoluteStrokeWidth aria-hidden="true" />
			</button>
		</div>
	);
}

export interface AssistantRunSummary {
	readonly runIndex: number;
	readonly durationMs: number;
	readonly toolCount: number;
	readonly errorCount: number;
	readonly receipt?: RunReceipt;
}

export interface AssistantMessageSurfaceProps {
	surfaceId: string;
	entryId?: string;
	text: string;
	images?: readonly AgentImage[];
	streaming: boolean;
	surface?: "agent" | "conversation";
	connected: boolean;
	compact?: boolean;
	runSummary?: AssistantRunSummary;
	onFork?: (entryId: string) => void;
	onNavigateTree?: (targetId: string) => void;
}

export const AssistantMessageSurface = memo(function AssistantMessageSurface({
	surfaceId, entryId, text, images, streaming, surface = "agent", connected, compact = false, runSummary, onFork, onNavigateTree,
}: AssistantMessageSurfaceProps) {
	const metaParts: string[] = [];
	if (runSummary) {
		if (runSummary.durationMs > 0) metaParts.push(formatSpan(runSummary.durationMs));
		if (runSummary.toolCount > 0) metaParts.push(`${formatCount(runSummary.toolCount)} ${runSummary.toolCount === 1 ? "tool" : "tools"}`);
		if (runSummary.errorCount > 0) metaParts.push(`${runSummary.errorCount} err`);
	}

	return (
		<div
			className={cx("group/entry space-y-1.5 font-reading text-ink", compact ? "text-[13px] leading-[1.52]" : "text-[14px] leading-[1.65]")}
			data-assistant-surface={surfaceId}
			{...(streaming
				? surface === "conversation" ? { "data-conversation-streaming": surfaceId } : { "data-agent-streaming": surfaceId }
				: { "data-agent-assistant": "", ...(entryId ? { "data-entry-id": entryId } : {}) })}
		>
			{text && <StreamingMarkdown text={text} streaming={streaming} showCursor={streaming} />}
			{images && images.length > 0 && (
				<div className="flex flex-wrap gap-2">
					{images.map((img, index) => {
						const check = classifyImageContent(img);
						return check.kind === "allowed" ? (
							<img key={`${entryId ?? surfaceId}-img-${index}`} src={check.src} alt="" className="max-h-72 rounded-[6px] border border-line object-contain" />
						) : null;
					})}
				</div>
			)}
			{!streaming && runSummary?.receipt?.hasDeliverables && (
				<div className="pt-1">
					<RunReceiptBar receipt={runSummary.receipt} />
				</div>
			)}
			{!streaming && runSummary && <div className="mt-2 border-t border-line/45" aria-hidden="true" />}
			<div className="relative mt-1 flex h-[16px] items-center justify-between gap-2" data-assistant-footer-slot={streaming ? "streaming" : "settled"}>
				<span
					aria-hidden={!streaming}
					className={cx(
						"inline-flex h-[16px] items-center gap-1.5 text-[11px] leading-none text-subtle transition-opacity duration-(--dur-micro) ease-(--ease-standard) motion-reduce:transition-none",
						streaming ? "opacity-100" : "pointer-events-none opacity-0",
					)}
				>
					{streaming && (<><StatusGlyph mark="working" size={11} /><span>Streaming…</span></>)}
				</span>
				{!streaming && (
					<div className="absolute inset-0 flex items-center justify-between gap-2">
						{runSummary ? (
							<div className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] leading-none text-subtle/80 tnum" data-run-checkpoint={entryId ?? surfaceId}>
								<span>Run #{runSummary.runIndex}</span>
								{metaParts.length > 0 && (
									<>
										<span className="text-line-strong">·</span>
										<span className={cx(runSummary.errorCount > 0 && "text-muted")}>{metaParts.join(" · ")}</span>
									</>
								)}
							</div>
						) : (
							<span />
						)}
						{entryId && onFork && onNavigateTree && (
							<EntryActionBar entryId={entryId} copyTextValue={text || undefined} connected={connected} onFork={onFork} onNavigateTree={onNavigateTree} className="h-[16px]" />
						)}
					</div>
				)}
			</div>
		</div>
	);
});

export const AssistantProseView = memo(function AssistantProseView({
	item, connected, compact = false, onFork, onNavigateTree,
}: { item: AssistantProseItem; connected: boolean; compact?: boolean; onFork: (entryId: string) => void; onNavigateTree: (targetId: string) => void }) {
	return <AssistantMessageSurface surfaceId={item.id} entryId={item.id} text={item.text} images={item.images} streaming={false} connected={connected} compact={compact} onFork={onFork} onNavigateTree={onNavigateTree} />;
});

export interface UserPromptBubbleProps {
	surfaceId: string;
	entryId?: string;
	runIndex?: number;
	text: string;
	imageCount: number;
	optimistic: boolean;
	surface?: "agent" | "conversation";
	connected: boolean;
	compact?: boolean;
	onFork?: (entryId: string) => void;
	onNavigateTree?: (targetId: string) => void;
}

export const UserPromptBubble = memo(function UserPromptBubble({
	surfaceId, entryId, runIndex, text, imageCount, optimistic, surface = "agent", connected, compact = false, onFork, onNavigateTree,
}: UserPromptBubbleProps) {
	const [expanded, setExpanded] = useState(false);
	const isLong = !compact && (text.length > 260 || text.split("\n").length > 5);

	return (
		<div
			className={cx(
				"group/entry relative first:mt-0",
				compact ? "mt-3" : "mt-5",
				optimistic && "pika-bubble-morph",
			)}
			data-user-surface={surfaceId}
			data-agent-user-prompt=""
			{...(runIndex !== undefined ? { "data-run-directive": String(runIndex) } : {})}
			{...(optimistic
				? surface === "conversation" ? { "data-conversation-optimistic-prompt": surfaceId } : { "data-agent-optimistic-prompt": surfaceId }
				: entryId ? { "data-entry-id": entryId } : {})}
		>
			<div
				className={cx(
					"flex items-start gap-2.5 rounded-[7px] border border-line/70 bg-soft transition-colors",
					compact ? "px-2.5 py-1.5" : "px-3.5 py-2",
				)}
			>
				{runIndex !== undefined && (
					<span
						className={cx(
							"mt-[3px] shrink-0 font-mono text-[11px] font-medium leading-none text-subtle tnum",
							optimistic && "text-signal",
						)}
					>
						#{runIndex}
					</span>
				)}
				<div className="min-w-0 flex-1">
					{text && (
						<p
							className={cx(
								"whitespace-pre-wrap break-words font-reading font-medium text-ink",
								compact ? "text-[13px] leading-[1.48]" : "text-[14px] leading-[1.52]",
								isLong && !expanded && "line-clamp-4",
							)}
						>
							{text}
						</p>
					)}
					{(imageCount > 0 || isLong) && (
						<div className="mt-1 flex items-center gap-2.5 text-[11px] text-subtle">
							{imageCount > 0 && <span>{imageCount} attached image(s)</span>}
							{isLong && (
								<button
									type="button"
									onClick={() => setExpanded((v) => !v)}
									className="cursor-pointer font-medium text-muted hover:text-ink"
								>
									{expanded ? "Show less" : "Show full directive"}
								</button>
							)}
						</div>
					)}
				</div>
				{!optimistic && entryId && onFork && onNavigateTree && (
					<EntryActionBar
						entryId={entryId}
						copyTextValue={text || undefined}
						connected={connected}
						onFork={onFork}
						onNavigateTree={onNavigateTree}
						className="mt-px shrink-0"
					/>
				)}
			</div>
		</div>
	);
});

export const SessionEntryView = memo(function SessionEntryView({
	entry, loadedContent, loadingEntry, connected, compact = false, onReadEntry, onFork, onNavigateTree,
}: {
	entry: AgentAttachEntry; loadedContent?: string; loadingEntry: boolean; connected: boolean; compact?: boolean;
	onReadEntry?: (entryId: string) => void; onFork: (entryId: string) => void; onNavigateTree: (targetId: string) => void;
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
						<button type="button" disabled={!connected || loadingEntry} onClick={() => onReadEntry(entry.id)} className={cx(BUTTON.secondary, "ml-auto inline-flex h-6 items-center gap-1.5 px-2 text-[11.5px]")} data-load-oversized={entry.id}>
							{showLoadingEntry && <WorkingRing size={10} />}
							<span>{showLoadingEntry ? "Streaming chunks…" : "Load full entry"}</span>
						</button>
					)}
				</div>
				{loadedContent ? (
					<pre className="mt-2 max-h-96 overflow-auto rounded-[4px] border border-line bg-page p-2 font-mono text-[11.5px] whitespace-pre-wrap" data-oversized-loaded={entry.id}>{loadedContent}</pre>
				) : (
					<pre className="mt-2 overflow-x-auto font-mono text-[11.5px] whitespace-pre-wrap text-muted">{sanitize(entry.preview)}</pre>
				)}
			</div>
		);
	}

	const rec = entry as SessionEntryRecord;
	const msg = asRecord(rec.message);
	const role = typeof msg?.role === "string" ? msg.role : rec.type;

	if (role === "user") {
		return <UserPromptBubble surfaceId={rec.id} entryId={rec.id} text={contentText(msg?.content, "")} imageCount={contentImages(msg?.content).length} optimistic={false} connected={connected} compact={compact} onFork={onFork} onNavigateTree={onNavigateTree} />;
	}
	if (rec.type === "compaction") {
		return (
			<div className="flex items-center gap-3 py-1 text-[12px] text-subtle" data-entry-compaction={rec.id}>
				<span className="h-px flex-1 bg-line" aria-hidden="true" />
				<span>Context compacted</span>
				<span className="h-px flex-1 bg-line" aria-hidden="true" />
			</div>
		);
	}
	return null;
});

export function JumpToBottomChip({ visible, hasUnread, onClick }: { visible: boolean; hasUnread: boolean; onClick: () => void }) {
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
				{hasUnread && <span className="size-1.5 shrink-0 rounded-full bg-blue-glyph" data-jump-unread-dot="" aria-hidden="true" />}
				<span>Jump to bottom</span>
				<ArrowDown size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0 text-muted" />
			</button>
		</div>
	);
}

const EMPTY_HANDOFF_KEYS: ReadonlyMap<string, string> = new Map<string, string>();
const EMPTY_ENTRIES: readonly AgentAttachEntry[] = [];
const EMPTY_STREAMING_MESSAGES: readonly StreamingMessageState[] = [];
const EMPTY_BASH_EXECUTIONS: readonly StreamingBashState[] = [];
const EMPTY_PENDING_REQUESTS: readonly PendingAgentUIRequest[] = [];
const EMPTY_RESOLVED_APPROVALS: readonly ResolvedApprovalRecord[] = [];
const LIVE_TAIL_MAX_ITEMS = 2;
export const TRANSCRIPT_VIRTUALIZE_THRESHOLD = 60;
const TRANSCRIPT_VIRTUAL_OVERSCAN = 8;

type TranscriptViewportMode = "pending" | "virtualized" | "fallback";

function useTranscriptViewportMode(element: HTMLElement | null): TranscriptViewportMode {
	const [mode, setMode] = useState<TranscriptViewportMode>("pending");
	useLayoutEffect(() => {
		if (!element) return;
		const measure = () => {
			const next: TranscriptViewportMode = element.clientHeight > 0 && element.clientWidth > 0 ? "virtualized" : "fallback";
			setMode((current) => (current === next ? current : next));
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [element]);
	return mode;
}

function estimateTranscriptItemHeight(item: TranscriptGroupItem | undefined, compact: boolean): number {
	if (!item) return 72;
	if (item.kind === "worklog") return 34;
	if (item.kind === "approval_resolution") return 76;
	if (item.kind === "assistant") {
		const lines = Math.min(20, Math.max(2, Math.ceil(item.text.length / 78)));
		return Math.round(lines * (compact ? 20 : 23) + 32);
	}
	return compact ? 48 : 64;
}

export interface AgentLiveStreamRegionProps {
	streamSource: AgentStreamSource | null;
	scrollEl?: HTMLDivElement | null;
	node: string;
	agentId: string;
	cwd?: string;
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
	pendingRequests?: readonly PendingAgentUIRequest[];
	resolvedApprovals?: readonly ResolvedApprovalRecord[];
	spawnPhase?: SpawnPhase;
	lastRollback?: AgentMutationMeta["lastRollback"];
	onRespond?: (requestId: string, response: AgentUIResponse) => Promise<void>;
}

const spawnStatusLabel = (phase: SpawnPhase, surface: "agent" | "conversation") =>
	phase === "creating_worktree" ? "Creating worktree…" : phase === "spawning" ? (surface === "conversation" ? "Starting conversation…" : "Starting agent…") : phase === "queued" ? "Queued (worker pool busy)…" : "Hydrating session…";

interface ApprovalRenderItem { requestId: string; request?: PendingAgentUIRequest; resolved?: ResolvedApprovalRecord; anchorEntryId: string | null }

interface RunTimelineMeta {
	userRunIndex: ReadonlyMap<number, number>;
	assistantSummary: ReadonlyMap<number, AssistantRunSummary>;
	worklogTrailingReceipt: ReadonlyMap<number, RunReceipt>;
	totalRuns: number;
}

const approvalResolutionToRecord = (item: ApprovalResolutionItem): ResolvedApprovalRecord => ({
	requestId: item.requestId, method: item.method, title: item.title,
	...(item.summary ? { summary: item.summary } : {}), outcomeTone: item.outcomeTone, decisionLabel: item.decisionLabel,
	...(item.note ? { note: item.note } : {}), anchorEntryId: null, resolvedAt: item.resolvedAt, phase: "settled",
});

function toggleKeysInSet(prev: ReadonlySet<string>, keys: readonly string[], next: boolean): ReadonlySet<string> {
	if (keys.every((k) => prev.has(k) === next)) return prev;
	const copy = new Set(prev);
	for (const key of keys) next ? copy.add(key) : copy.delete(key);
	return copy;
}

function formatPendingToolsLabel(pendingTools: StreamingMessageState["pendingTools"]): string | undefined {
	if (!pendingTools || pendingTools.length === 0) return undefined;
	const names = pendingTools.map((tool) => tool.name).filter((name): name is string => Boolean(name));
	if (names.length === 1) return `Preparing ${names[0]}…`;
	if (names.length > 1) return `Preparing ${names.length} actions (${names.slice(0, 2).join(", ")}${names.length > 2 ? ", …" : ""})…`;
	return pendingTools.length > 1 ? `Preparing ${pendingTools.length} actions…` : "Preparing action…";
}

function renderApprovalCard(
	agentId: string,
	item: ApprovalRenderItem,
	lastRollback: AgentMutationMeta["lastRollback"],
	onRespond?: (requestId: string, response: AgentUIResponse) => Promise<void>,
): ReactNode {
	const rollbackMsg = lastRollback?.lane === `agent:${agentId}:respond:${item.requestId}` ? lastRollback.message : undefined;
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
}

interface SharedTranscriptRenderParams {
	agentId: string;
	cwd?: string;
	surface: "agent" | "conversation";
	connected: boolean;
	compact: boolean;
	loadedEntries?: Readonly<Record<string, string>>;
	loadingEntries: ReadonlySet<string>;
	runTimelineMeta: RunTimelineMeta;
	anchoredApprovals: ReadonlyMap<number, ApprovalRenderItem[]>;
	expandedWorklogKeys: ReadonlySet<string>;
	expandedLiveThinkingKeys: ReadonlySet<string>;
	onToggleWorklogExpanded: (encodedKeys: string, next: boolean) => void;
	onReadEntry?: (entryId: string) => void;
	onFork: (entryId: string) => void;
	onNavigateTree: (targetId: string) => void;
	lastRollback?: AgentMutationMeta["lastRollback"];
	onRespond?: (requestId: string, response: AgentUIResponse) => Promise<void>;
}

function renderHistoricalItemNodes(item: TranscriptGroupItem, index: number, p: SharedTranscriptRenderParams): ReactNode[] {
	const out: ReactNode[] = [];
	if (item.kind === "worklog") {
		out.push(
			<WorklogGroupView
				key={item.id}
				block={item}
				isLive={false}
				{...(p.cwd ? { cwd: p.cwd } : {})}
				expanded={p.expandedWorklogKeys.has(item.id)}
				turnKey={item.id}
				onToggleExpanded={p.onToggleWorklogExpanded}
				defaultThinkingExpanded={p.expandedLiveThinkingKeys.has(item.id)}
				{...(p.connected ? { onFork: p.onFork, onNavigateTree: p.onNavigateTree } : {})}
			/>,
		);
		const trailingReceipt = p.runTimelineMeta.worklogTrailingReceipt.get(index);
		if (trailingReceipt) {
			out.push(<RunReceiptBar key={`receipt:${item.id}`} receipt={trailingReceipt} />);
		}
	} else if (item.kind === "assistant") {
		const summary = p.surface === "agent" ? p.runTimelineMeta.assistantSummary.get(index) : undefined;
		out.push(
			<AssistantMessageSurface
				key={item.id}
				surfaceId={item.id}
				entryId={item.id}
				text={item.text}
				images={item.images}
				streaming={false}
				surface={p.surface}
				connected={p.connected}
				compact={p.compact}
				{...(summary ? { runSummary: summary } : {})}
				onFork={p.onFork}
				onNavigateTree={p.onNavigateTree}
			/>,
		);
	} else if (item.kind === "approval_resolution") {
		out.push(<ApprovalCard key={item.id} agentId={p.agentId} entryId={item.entryId} persisted resolved={approvalResolutionToRecord(item)} />);
	} else {
		const userRecord = !isOversizedStub(item.entry) ? (item.entry as SessionEntryRecord) : undefined;
		const userMsg = userRecord ? asRecord(userRecord.message) : undefined;
		if (userRecord && userMsg?.role === "user") {
			const runIndex = p.surface === "agent" ? p.runTimelineMeta.userRunIndex.get(index) : undefined;
			out.push(
				<UserPromptBubble
					key={item.entry.id}
					surfaceId={item.entry.id}
					entryId={userRecord.id}
					{...(runIndex !== undefined ? { runIndex } : {})}
					text={contentText(userMsg.content, "")}
					imageCount={contentImages(userMsg.content).length}
					optimistic={false}
					surface={p.surface}
					connected={p.connected}
					compact={p.compact}
					onFork={p.onFork}
					onNavigateTree={p.onNavigateTree}
				/>,
			);
		} else {
			out.push(
				<SessionEntryView
					key={item.entry.id}
					entry={item.entry}
					loadedContent={p.loadedEntries?.[item.entry.id]}
					loadingEntry={p.loadingEntries.has(item.entry.id)}
					connected={p.connected}
					compact={p.compact}
					{...(p.onReadEntry ? { onReadEntry: p.onReadEntry } : {})}
					onFork={p.onFork}
					onNavigateTree={p.onNavigateTree}
				/>,
			);
		}
	}
	for (const approval of p.anchoredApprovals.get(index) ?? []) {
		out.push(renderApprovalCard(p.agentId, approval, p.lastRollback, p.onRespond));
	}
	return out;
}

interface HistoricalTranscriptListProps extends SharedTranscriptRenderParams {
	scrollEl: HTMLDivElement | null;
	grouped: readonly TranscriptGroupItem[];
	count: number;
}

function VirtualizedHistoricalTranscriptList(props: HistoricalTranscriptListProps) {
	"use no memo";
	const { scrollEl, grouped, count, surface, compact } = props;
	const mode = useTranscriptViewportMode(scrollEl);
	const virtualized = mode === "virtualized";
	const gapPx = surface === "conversation" ? 10 : compact ? 8 : 12;

	const virtualizer = useVirtualizer({
		count,
		getScrollElement: () => scrollEl,
		estimateSize: (index) => estimateTranscriptItemHeight(grouped[index], compact),
		overscan: TRANSCRIPT_VIRTUAL_OVERSCAN,
		gap: gapPx,
		getItemKey: (index) => grouped[index]?.id ?? index,
		initialOffset: () => scrollEl?.scrollTop ?? 0,
		observeElementOffset: (instance, cb) => {
			const el = instance.scrollElement;
			if (el) {
				const maxOffset = Math.max(0, el.scrollHeight - el.clientHeight);
				const current = Math.min(el.scrollTop, maxOffset);
				if (current > 0) cb(current, false);
			}
			return defaultObserveElementOffset(instance, cb);
		},
		scrollToFn: (offset, options, instance) => {
			const el = instance.scrollElement;
			const target = offset + (options.adjustments ?? 0);
			if (el && Math.abs(el.scrollTop - target) < 0.5) return;
			elementScroll(offset, options, instance);
		},
		measureElement: (element, entry, instance) => {
			const measured = defaultMeasureElement(element, entry, instance);
			if (measured > 0) return measured;
			return estimateTranscriptItemHeight(grouped[instance.indexFromElement(element)], compact);
		},
		enabled: virtualized,
	});
	virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => item.start < (instance.scrollOffset ?? 0);

	if (!virtualized) {
		const fallbackNodes: ReactNode[] = [];
		for (let i = 0; i < count; i++) {
			fallbackNodes.push(...renderHistoricalItemNodes(grouped[i]!, i, props));
		}
		return <>{fallbackNodes}</>;
	}

	const virtualItems = virtualizer.getVirtualItems();
	return (
		<div
			className="relative w-full shrink-0"
			style={{ height: virtualizer.getTotalSize() }}
			data-transcript-virtualized="true"
		>
			{virtualItems.map((vItem) => {
				const item = grouped[vItem.index]!;
				return (
					<div
						key={vItem.key}
						data-index={vItem.index}
						ref={virtualizer.measureElement}
						className={cx("absolute top-0 left-0 flex w-full flex-col", surface === "conversation" ? "gap-2.5" : compact ? "gap-2" : "gap-3")}
						style={{ transform: `translateY(${vItem.start}px)` }}
					>
						{renderHistoricalItemNodes(item, vItem.index, props)}
					</div>
				);
			})}
		</div>
	);
}

/** Memoized historical transcript list — NOT subscribed to `useAgentStream`, so 60fps streaming never touches it. */
const HistoricalTranscriptList = memo(function HistoricalTranscriptList(props: HistoricalTranscriptListProps) {
	const { grouped, count } = props;
	if (count <= 0) return null;
	if (count >= TRANSCRIPT_VIRTUALIZE_THRESHOLD) {
		return <VirtualizedHistoricalTranscriptList {...props} />;
	}
	const nodes: ReactNode[] = [];
	for (let i = 0; i < count; i++) {
		nodes.push(...renderHistoricalItemNodes(grouped[i]!, i, props));
	}
	return <>{nodes}</>;
});

interface LiveTailRegionProps extends SharedTranscriptRenderParams {
	streamSource: AgentStreamSource | null;
	node: string;
	grouped: readonly TranscriptGroupItem[];
	tailStartIndex: number;
	hasVisibleEntries: boolean;
	visibleOptimisticPrompts: readonly OptimisticUserPrompt[];
	fallbackStreamingMessages: readonly StreamingMessageState[];
	fallbackBashExecutions: readonly StreamingBashState[];
	running: boolean;
	attaching: boolean;
	emptyMessage: string;
	pendingWakingLabel: string;
	pendingThinkingLabel: string;
	onStreamMutate?: () => void;
	trailingApprovals: readonly ApprovalRenderItem[];
	resolvedApprovalsCount: number;
	spawnPhase?: SpawnPhase;
	onToggleLiveThinking: (turnKey: string, next: boolean) => void;
	onAliasWorklogKeys: (blockId: string, aliasKeys: readonly string[]) => void;
}

/** Subscribed exclusively to `useAgentStream` for the active tail slice + live streaming deltas & zero-flicker handoff. */
const LiveTailRegion = memo(function LiveTailRegion({
	streamSource, node, agentId, cwd, surface, grouped, tailStartIndex, hasVisibleEntries, visibleOptimisticPrompts,
	loadedEntries, loadingEntries, fallbackStreamingMessages, fallbackBashExecutions, running, connected, compact,
	attaching, emptyMessage, pendingWakingLabel, pendingThinkingLabel, onReadEntry, onFork, onNavigateTree,
	onStreamMutate, runTimelineMeta, anchoredApprovals, trailingApprovals, resolvedApprovalsCount, spawnPhase,
	lastRollback, onRespond, expandedWorklogKeys, expandedLiveThinkingKeys, onToggleWorklogExpanded,
	onToggleLiveThinking, onAliasWorklogKeys,
}: LiveTailRegionProps) {
	const stream = useAgentStream(streamSource, node, agentId);
	const liveStreamingMessages = stream ? stream.streamingMessages : fallbackStreamingMessages;
	const liveBashExecutions = stream ? stream.bashExecutions : fallbackBashExecutions;
	const handoffKeys = stream ? stream.handoffKeys : EMPTY_HANDOFF_KEYS;

	const notifyStreamMutate = useEffectEvent(() => onStreamMutate?.());
	useEffect(() => {
		if (liveStreamingMessages.length > 0 || liveBashExecutions.length > 0) notifyStreamMutate();
	}, [liveBashExecutions, liveStreamingMessages]);

	// Propagate any expanded handoff alias onto the settled worklog `block.id` so expansion survives moving into `<HistoricalTranscriptList>`.
	useEffect(() => {
		if (handoffKeys.size === 0 || expandedWorklogKeys.size === 0) return;
		for (let i = tailStartIndex; i < grouped.length; i++) {
			const item = grouped[i];
			if (item?.kind !== "worklog") continue;
			const keys = collectWorklogKeys(item, handoffKeys);
			if (keys.length > 1 && !expandedWorklogKeys.has(item.id) && keys.some((k) => expandedWorklogKeys.has(k))) {
				onAliasWorklogKeys(item.id, keys);
			}
		}
	}, [expandedWorklogKeys, grouped, handoffKeys, onAliasWorklogKeys, tailStartIndex]);

	const isEmpty = !hasVisibleEntries && visibleOptimisticPrompts.length === 0 && liveStreamingMessages.length === 0 && liveBashExecutions.length === 0 && resolvedApprovalsCount === 0 && spawnPhase === undefined;
	const showAttaching = useDelayedPending(attaching && isEmpty);
	const hasPendingWork = (visibleOptimisticPrompts.length > 0 || spawnPhase !== undefined) && liveStreamingMessages.length === 0 && liveBashExecutions.length === 0;
	const showSpawnStatus = useDelayedPending(hasPendingWork && spawnPhase !== undefined, { showDelayMs: 200, minHoldMs: 300 });
	const showPendingStatus = hasPendingWork && (spawnPhase !== undefined ? showSpawnStatus : true);
	const pendingStatusText = spawnPhase ? spawnStatusLabel(spawnPhase, surface) : visibleOptimisticPrompts.some((p) => p.waking) ? pendingWakingLabel : pendingThinkingLabel;

	const nodes: ReactNode[] = [];
	if (isEmpty) {
		if (attaching) {
			if (showAttaching) {
				nodes.push(
					<div key="__attaching__" className="flex items-center justify-center gap-2 py-8 text-[12px] text-subtle" data-agent-attaching="">
						<WorkingRing size={12} /><span>Loading thread…</span>
					</div>,
				);
			}
		} else {
			nodes.push(
				<p key="__empty__" className={cx("text-center text-[13px] text-subtle", surface === "conversation" ? "py-10" : "py-6")} {...(surface === "conversation" ? { "data-conversation-empty": "" } : { "data-agent-empty": "" })}>
					{emptyMessage}
				</p>,
			);
		}
	}

	const lastGroupIndex = grouped.length - 1;
	const trailingItem = lastGroupIndex >= 0 ? grouped[lastGroupIndex] : undefined;
	const firstLiveStreaming = visibleOptimisticPrompts.length === 0 ? liveStreamingMessages[0] : undefined;
	const firstPendingLabel = formatPendingToolsLabel(firstLiveStreaming?.pendingTools);
	const canFoldIntoTrailingWorklog = Boolean(
		trailingItem?.kind === "worklog" &&
		firstLiveStreaming &&
		(Boolean(firstLiveStreaming.thinking) || (Boolean(firstPendingLabel) && !firstLiveStreaming.text)),
	);
	const foldedMessageId = canFoldIntoTrailingWorklog ? firstLiveStreaming!.messageId : undefined;
	const foldedPendingTools = Boolean(canFoldIntoTrailingWorklog && firstPendingLabel && !firstLiveStreaming!.text);
	const trailingWorklogLiveActivity: WorklogLiveActivity | undefined = canFoldIntoTrailingWorklog
		? {
				messageId: firstLiveStreaming!.messageId,
				...(firstLiveStreaming!.thinking
					? {
							thinking: firstLiveStreaming!.thinking,
							thinkingActive: !firstLiveStreaming!.text && !firstPendingLabel,
						}
					: {}),
				...(foldedPendingTools && firstPendingLabel ? { pendingToolsLabel: firstPendingLabel } : {}),
			}
		: undefined;
	const hasActiveActivityAfterTrailingWorklog = Boolean(
		visibleOptimisticPrompts.length > 0 ||
		liveBashExecutions.length > 0 ||
		(firstLiveStreaming && Boolean(firstLiveStreaming.text)) ||
		liveStreamingMessages.length > 1,
	);

	for (let index = tailStartIndex; index < grouped.length; index++) {
		const item = grouped[index]!;
		if (item.kind === "worklog") {
			const worklogKeys = collectWorklogKeys(item, handoffKeys);
			const isTrailing = index === lastGroupIndex;
			if (isTrailing && foldedMessageId && !worklogKeys.includes(foldedMessageId)) {
				worklogKeys.push(foldedMessageId);
			}
			const worklogIsLive = Boolean(running && isTrailing && !hasActiveActivityAfterTrailingWorklog);
			nodes.push(
				<WorklogGroupView
					key={item.id}
					block={item}
					isLive={worklogIsLive}
					{...(cwd ? { cwd } : {})}
					{...(isTrailing && trailingWorklogLiveActivity ? { liveActivity: trailingWorklogLiveActivity } : {})}
					expanded={worklogKeys.some((key) => expandedWorklogKeys.has(key))}
					turnKey={worklogKeys.join("\0")}
					onToggleExpanded={onToggleWorklogExpanded}
					defaultThinkingExpanded={worklogKeys.some((key) => expandedLiveThinkingKeys.has(key))}
					{...(connected ? { onFork, onNavigateTree } : {})}
				/>,
			);
			const trailingReceipt = runTimelineMeta.worklogTrailingReceipt.get(index);
			if (trailingReceipt && !worklogIsLive && !(isTrailing && liveStreamingMessages.length > 0)) {
				nodes.push(<RunReceiptBar key={`receipt:${item.id}`} receipt={trailingReceipt} />);
			}
		} else if (item.kind === "assistant") {
			const surfaceKey = handoffKeys.get(item.id) ?? item.id;
			const summary = surface === "agent" ? runTimelineMeta.assistantSummary.get(index) : undefined;
			nodes.push(<AssistantMessageSurface key={surfaceKey} surfaceId={surfaceKey} entryId={item.id} text={item.text} images={item.images} streaming={false} surface={surface} connected={connected} compact={compact} {...(summary ? { runSummary: summary } : {})} onFork={onFork} onNavigateTree={onNavigateTree} />);
		} else if (item.kind === "approval_resolution") {
			nodes.push(<ApprovalCard key={handoffKeys.get(item.entryId) ?? item.id} agentId={agentId} entryId={item.entryId} persisted resolved={approvalResolutionToRecord(item)} />);
		} else {
			const entryKey = handoffKeys.get(item.entry.id) ?? item.entry.id;
			const userRecord = !isOversizedStub(item.entry) ? (item.entry as SessionEntryRecord) : undefined;
			const userMsg = userRecord ? asRecord(userRecord.message) : undefined;
			if (userRecord && userMsg?.role === "user") {
				const runIndex = surface === "agent" ? runTimelineMeta.userRunIndex.get(index) : undefined;
				nodes.push(<UserPromptBubble key={entryKey} surfaceId={entryKey} entryId={userRecord.id} {...(runIndex !== undefined ? { runIndex } : {})} text={contentText(userMsg.content, "")} imageCount={contentImages(userMsg.content).length} optimistic={false} surface={surface} connected={connected} compact={compact} onFork={onFork} onNavigateTree={onNavigateTree} />);
			} else {
				nodes.push(<SessionEntryView key={entryKey} entry={item.entry} loadedContent={loadedEntries?.[item.entry.id]} loadingEntry={loadingEntries.has(item.entry.id)} connected={connected} compact={compact} {...(onReadEntry ? { onReadEntry } : {})} onFork={onFork} onNavigateTree={onNavigateTree} />);
			}
		}
		for (const approval of anchoredApprovals.get(index) ?? []) {
			nodes.push(renderApprovalCard(agentId, approval, lastRollback, onRespond));
		}
	}

	visibleOptimisticPrompts.forEach((prompt, idx) => {
		const runIndex = surface === "agent" ? runTimelineMeta.totalRuns + idx + 1 : undefined;
		nodes.push(<UserPromptBubble key={prompt.id} surfaceId={prompt.id} {...(runIndex !== undefined ? { runIndex } : {})} text={prompt.text} imageCount={prompt.imageCount} optimistic surface={surface} connected={connected} compact={compact} />);
	});
	if (showPendingStatus) {
		nodes.push(
			<div key="__pending-status__" className="row-in inline-flex items-center gap-2 py-1 text-[12px] text-subtle" {...(spawnPhase ? { "data-speculative-phase": spawnPhase } : {})} {...(surface === "conversation" ? { "data-conversation-pending-status": "" } : { "data-agent-pending-status": "" })}>
				<StatusGlyph mark="working" size={11} /><span>{pendingStatusText}</span>
			</div>,
		);
	}
	for (const msg of liveStreamingMessages) {
		const isFolded = msg.messageId === foldedMessageId;
		const pendingLabel = formatPendingToolsLabel(msg.pendingTools);
		if (msg.thinking && !isFolded) {
			const thinkingLive = !msg.text && !pendingLabel;
			nodes.push(
				<StreamingThinkingBlock
					key={`thinking:${msg.messageId}`}
					thinking={msg.thinking}
					isLive={thinkingLive}
					expanded={expandedWorklogKeys.has(msg.messageId)}
					turnKey={msg.messageId}
					onToggleExpanded={onToggleLiveThinking}
				/>,
			);
		}
		if (msg.text) {
			nodes.push(<AssistantMessageSurface key={msg.messageId} surfaceId={msg.messageId} text={msg.text} streaming surface={surface} connected={connected} compact={compact} />);
		}
		if (pendingLabel && !(isFolded && foldedPendingTools)) {
			nodes.push(
				<div key={`toolcall:${msg.messageId}`} className="row-in inline-flex items-center gap-2 py-0.5 text-[12px] text-subtle" data-streaming-toolcall={msg.messageId}>
					<StatusGlyph mark="working" size={11} />
					<span>{pendingLabel}</span>
				</div>,
			);
		}
	}
	for (const bash of liveBashExecutions) nodes.push(<StreamingBashBlock key={`bash:${bash.id}`} id={bash.id} command={bash.command} stdout={bash.stdout} stderr={bash.stderr} />);
	for (const approval of trailingApprovals) nodes.push(renderApprovalCard(agentId, approval, lastRollback, onRespond));

	return <>{nodes}</>;
});

export const AgentLiveStreamRegion = memo(function AgentLiveStreamRegion({
	streamSource, scrollEl = null, node, agentId, cwd, surface = "agent", grouped, hasVisibleEntries, visibleOptimisticPrompts, loadedEntries, loadingEntries,
	fallbackStreamingMessages, fallbackBashExecutions, running, connected, compact = false, attaching = false, emptyMessage,
	pendingWakingLabel, pendingThinkingLabel, onReadEntry, onFork, onNavigateTree, onStreamMutate,
	pendingRequests = EMPTY_PENDING_REQUESTS, resolvedApprovals = EMPTY_RESOLVED_APPROVALS, spawnPhase, lastRollback, onRespond,
}: AgentLiveStreamRegionProps) {
	const [expandedWorklogKeys, setExpandedWorklogKeys] = useState<ReadonlySet<string>>(() => new Set());
	const [expandedLiveThinkingKeys, setExpandedLiveThinkingKeys] = useState<ReadonlySet<string>>(() => new Set());

	const handleToggleWorklogExpanded = useCallback((encodedKeys: string, next: boolean) => {
		const keys = encodedKeys.split("\0").filter(Boolean);
		if (keys.length === 0) return;
		setExpandedWorklogKeys((prev) => toggleKeysInSet(prev, keys, next));
		if (!next) setExpandedLiveThinkingKeys((prev) => toggleKeysInSet(prev, keys, false));
	}, []);

	const handleToggleLiveThinking = useCallback((turnKey: string, next: boolean) => {
		setExpandedWorklogKeys((prev) => toggleKeysInSet(prev, [turnKey], next));
		setExpandedLiveThinkingKeys((prev) => toggleKeysInSet(prev, [turnKey], next));
	}, []);

	const handleAliasWorklogKeys = useCallback((blockId: string, aliasKeys: readonly string[]) => {
		setExpandedWorklogKeys((prev) => toggleKeysInSet(prev, [blockId], true));
		setExpandedLiveThinkingKeys((prev) => (aliasKeys.some((k) => prev.has(k)) ? toggleKeysInSet(prev, [blockId], true) : prev));
	}, []);

	const { anchoredApprovals, trailingApprovals } = useMemo(() => {
		const indexById = new Map<string, number>();
		const seenIds = new Set<string>();
		grouped.forEach((item, i) => {
			if (item.kind === "worklog") {
				indexById.set(item.id, i);
				indexById.set(item.firstEntryId, i);
				indexById.set(item.lastEntryId, i);
				for (const id of item.entryIds) indexById.set(id, i);
			} else if (item.kind === "assistant") {
				indexById.set(item.id, i);
			} else if (item.kind === "approval_resolution") {
				indexById.set(item.entryId, i);
				seenIds.add(item.requestId);
			} else {
				indexById.set(item.entry.id, i);
			}
		});

		const merged: ApprovalRenderItem[] = [];
		for (const rec of resolvedApprovals) {
			if (seenIds.has(rec.requestId)) continue;
			seenIds.add(rec.requestId);
			merged.push({ requestId: rec.requestId, ...(rec.pendingSnapshot ? { request: rec.pendingSnapshot } : {}), resolved: rec, anchorEntryId: rec.anchorEntryId });
		}
		for (const req of pendingRequests) {
			if (seenIds.has(req.id)) continue;
			seenIds.add(req.id);
			merged.push({ requestId: req.id, request: req, anchorEntryId: null });
		}

		const anchored = new Map<number, ApprovalRenderItem[]>();
		const trailing: ApprovalRenderItem[] = [];
		for (const item of merged) {
			const slot = item.anchorEntryId !== null ? indexById.get(item.anchorEntryId) : undefined;
			if (slot !== undefined) (anchored.get(slot) ?? (anchored.set(slot, []), anchored.get(slot)!)).push(item);
			else trailing.push(item);
		}
		return { anchoredApprovals: anchored, trailingApprovals: trailing };
	}, [grouped, pendingRequests, resolvedApprovals]);

	const runTimelineMeta = useMemo<RunTimelineMeta>(() => {
		const userRunIndex = new Map<number, number>();
		const assistantSummary = new Map<number, AssistantRunSummary>();
		const worklogTrailingReceipt = new Map<number, RunReceipt>();

		let currentRunIdx = 0;
		let runWorklogs: WorklogBlock[] = [];
		let lastAssistantIdx: number | null = null;
		let lastWorklogIdx: number | null = null;

		const finalizeRun = () => {
			if (currentRunIdx === 0 && runWorklogs.length === 0 && lastAssistantIdx === null) return;
			const runNumber = currentRunIdx > 0 ? currentRunIdx : 1;
			const receipt = extractRunReceipt(runWorklogs, cwd);
			if (lastAssistantIdx !== null) {
				const toolCount = runWorklogs.reduce((sum, w) => sum + (w.toolCount ?? 0), 0);
				const errorCount = runWorklogs.reduce((sum, w) => sum + w.errorCount, 0);
				const durationMs = runWorklogs.reduce((sum, w) => sum + (w.thinkingDurationMs ?? 0) + (w.toolDurationMs ?? 0), 0);
				assistantSummary.set(lastAssistantIdx, {
					runIndex: runNumber,
					durationMs,
					toolCount,
					errorCount,
					...(receipt.hasDeliverables ? { receipt } : {}),
				});
			} else if (lastWorklogIdx !== null && receipt.hasDeliverables) {
				worklogTrailingReceipt.set(lastWorklogIdx, receipt);
			}
		};

		grouped.forEach((item, index) => {
			const isUser =
				item.kind === "entry" &&
				!isOversizedStub(item.entry) &&
				asRecord((item.entry as SessionEntryRecord).message)?.role === "user";
			if (isUser) {
				finalizeRun();
				currentRunIdx += 1;
				userRunIndex.set(index, currentRunIdx);
				runWorklogs = [];
				lastAssistantIdx = null;
				lastWorklogIdx = null;
				return;
			}
			if (item.kind === "worklog") {
				runWorklogs.push(item);
				lastWorklogIdx = index;
			} else if (item.kind === "assistant") {
				lastAssistantIdx = index;
			}
		});
		finalizeRun();

		return { userRunIndex, assistantSummary, worklogTrailingReceipt, totalRuns: currentRunIdx };
	}, [cwd, grouped]);

	const historicalCount = grouped.length > LIVE_TAIL_MAX_ITEMS ? grouped.length - LIVE_TAIL_MAX_ITEMS : 0;

	return (
		<>
			<HistoricalTranscriptList
				scrollEl={scrollEl}
				grouped={grouped}
				count={historicalCount}
				agentId={agentId}
				{...(cwd ? { cwd } : {})}
				surface={surface}
				connected={connected}
				compact={compact}
				loadedEntries={loadedEntries}
				loadingEntries={loadingEntries}
				runTimelineMeta={runTimelineMeta}
				anchoredApprovals={anchoredApprovals}
				expandedWorklogKeys={expandedWorklogKeys}
				expandedLiveThinkingKeys={expandedLiveThinkingKeys}
				onToggleWorklogExpanded={handleToggleWorklogExpanded}
				{...(onReadEntry ? { onReadEntry } : {})}
				onFork={onFork}
				onNavigateTree={onNavigateTree}
				lastRollback={lastRollback}
				{...(onRespond ? { onRespond } : {})}
			/>
			<LiveTailRegion
				streamSource={streamSource}
				node={node}
				agentId={agentId}
				{...(cwd ? { cwd } : {})}
				surface={surface}
				grouped={grouped}
				tailStartIndex={historicalCount}
				hasVisibleEntries={hasVisibleEntries}
				visibleOptimisticPrompts={visibleOptimisticPrompts}
				loadedEntries={loadedEntries}
				loadingEntries={loadingEntries}
				fallbackStreamingMessages={fallbackStreamingMessages}
				fallbackBashExecutions={fallbackBashExecutions}
				running={running}
				connected={connected}
				compact={compact}
				attaching={attaching}
				emptyMessage={emptyMessage}
				pendingWakingLabel={pendingWakingLabel}
				pendingThinkingLabel={pendingThinkingLabel}
				{...(onReadEntry ? { onReadEntry } : {})}
				onFork={onFork}
				onNavigateTree={onNavigateTree}
				{...(onStreamMutate ? { onStreamMutate } : {})}
				runTimelineMeta={runTimelineMeta}
				anchoredApprovals={anchoredApprovals}
				trailingApprovals={trailingApprovals}
				resolvedApprovalsCount={resolvedApprovals.length}
				{...(spawnPhase ? { spawnPhase } : {})}
				lastRollback={lastRollback}
				{...(onRespond ? { onRespond } : {})}
				expandedWorklogKeys={expandedWorklogKeys}
				expandedLiveThinkingKeys={expandedLiveThinkingKeys}
				onToggleWorklogExpanded={handleToggleWorklogExpanded}
				onToggleLiveThinking={handleToggleLiveThinking}
				onAliasWorklogKeys={handleAliasWorklogKeys}
			/>
		</>
	);
});

export function LiveOrchestrationInspector({
	selection,
	fallbackOrchestrationState,
	swarmActive = false,
	connected,
	onClose,
	onStopTask,
	onSteerWorker,
	onOrchestrationCommand,
	mutationMeta,
}: {
	selection: OrchestrationSelection;
	fallbackOrchestrationState?: OrchestrationStateSnapshot;
	swarmActive?: boolean;
	connected: boolean;
	onClose: () => void;
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onSteerWorker?: (workerId: string, message: string) => Promise<void>;
	onOrchestrationCommand?: (command: AgentOrchestrationCommand) => Promise<void>;
	mutationMeta?: AgentMutationMeta;
}) {
	const stream = useOptionalTargetAgentStream();
	const orchestrationState = stream?.orchestrationState ?? fallbackOrchestrationState;

	const liveSelection = useMemo<OrchestrationSelection>(() => {
		const view = parseOrchestrationView(orchestrationState, { swarmActive });
		return resolveLiveOrchestrationSelection(selection, view);
	}, [orchestrationState, selection, swarmActive]);

	return (
		<OrchestrationInspector
			selection={liveSelection}
			connected={connected}
			onClose={onClose}
			{...(onStopTask ? { onStopTask } : {})}
			{...(onSteerWorker ? { onSteerWorker } : {})}
			{...(onOrchestrationCommand ? { onOrchestrationCommand } : {})}
			{...(mutationMeta ? { mutationMeta } : {})}
		/>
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

export function AgentOverflowMenu({
	agent, home, connected, running, compacting = false, onCommand, onStop, onArchive, onDelete,
	onOpenBrowser, onOpenShell, onOpenDesktop, onError, triggerClassName,
}: AgentOverflowMenuProps) {
	const reportError = (failure: unknown) => onError?.(failure);
	const surfaceActions = [
		onOpenShell && { label: "New Shell", attr: "data-open-shell-tab", run: onOpenShell },
		onOpenBrowser && { label: "Open Browser", attr: "data-open-browser-tab", run: () => onOpenBrowser(agent.agentId) },
		onOpenDesktop && { label: "Open Desktop", attr: "data-open-desktop", run: onOpenDesktop },
	].filter(Boolean) as Array<{ label: string; attr: string; run: () => void }>;

	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger
				type="button"
				aria-label="Thread actions"
				data-tip="Thread actions"
				data-agent-overflow-menu=""
				className={triggerClassName ?? "inline-flex size-7 items-center justify-center rounded-[6px] ws-ghost outline-none focus-visible:outline-2 focus-visible:outline-accent"}
			>
				<Ellipsis size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
			</DropdownMenuTrigger>
			<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[200px]" data-agent-overflow-content="">
				{surfaceActions.length > 0 && (
					<>
						{surfaceActions.map((act) => (
							<DropdownMenuItem key={act.attr} disabled={!connected} onClick={act.run} {...{ [act.attr]: "" }}>{act.label}</DropdownMenuItem>
						))}
						<DropdownMenuSeparator />
					</>
				)}
				<DropdownMenuItem disabled={!connected || compacting} onClick={() => void onCommand(agent.agentId, { type: "compact" }).catch(reportError)} data-agent-compact="">
					{compacting ? "Compacting…" : "Compact"}
				</DropdownMenuItem>
				<DropdownMenuItem disabled={!connected} onClick={() => void onCommand(agent.agentId, { type: "new_session", parentSession: agent.sessionId }).catch(reportError)} data-agent-new-session="">
					New Session
				</DropdownMenuItem>
				{onArchive && (
					<DropdownMenuItem disabled={!connected} onClick={() => void onArchive(agent.agentId, !agent.archived).catch(reportError)} data-agent-archive="">
						{agent.archived ? "Unarchive" : "Archive"}
					</DropdownMenuItem>
				)}
				{(running || onDelete) && <DropdownMenuSeparator />}
				{running && (
					<DropdownMenuItem variant="destructive" disabled={!connected} onClick={() => void onStop(agent.agentId, "SIGTERM").catch(reportError)} data-agent-stop="">
						Stop process
					</DropdownMenuItem>
				)}
				{onDelete && <DropdownMenuItem variant="destructive" onClick={() => onDelete(agent)} data-agent-delete="">Delete</DropdownMenuItem>}
				{(agent.cwd || agent.pid !== undefined) && (
					<>
						<DropdownMenuSeparator />
						<div className="space-y-0.5 px-2 py-1 font-mono text-[11px] text-subtle select-text">
							{agent.cwd && <div className="truncate" data-tip={agent.cwd} data-agent-cwd="">{homePath(agent.cwd, home)}</div>}
							{agent.pid !== undefined && <div className="tabular-nums" data-agent-pid={agent.pid}>pid {agent.pid}</div>}
						</div>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export type { OptimisticUserPrompt };

export function filterUnmatchedOptimisticPrompts(
	prompts: readonly OptimisticUserPrompt[], agentId: string | undefined, entries: readonly AgentAttachEntry[],
): OptimisticUserPrompt[] {
	return reconcileOptimisticPromptsWithEntries(prompts, agentId, entries).remaining;
}

export interface AgentThreadTranscriptBodyProps
	extends Pick<
		AgentThreadViewProps,
		| "node" | "nodeName" | "home" | "thread" | "connected" | "changedFileItems" | "projectTerminals"
		| "onSelectTerminal" | "onNewProjectTerminal" | "onKillTerminal" | "onRestartTerminal" | "onSelectChangedFile"
		| "highlightsOpen" | "onCloseHighlights" | "onAttach" | "onDetach" | "onLoadMore" | "onReadEntry"
		| "onCommand" | "onRespond" | "onStop" | "onStopTask" | "onArchive" | "onDelete" | "onOpenBrowser"
		| "onOpenShell" | "chatrooms" | "onSelectChatroom" | "telemetry" | "streamSource" | "mutationMeta"
		| "mountKey" | "surface" | "compact" | "hideHeader"
	> {
	agent: AgentInfo;
	visibleOptimisticPrompts: readonly OptimisticUserPrompt[];
	scrollPinTrigger?: number;
	renderInspector?: boolean;
	onCommandError?: (message: string | undefined) => void;
}

const AGENT_STATUS_META: Readonly<Record<AgentRunState, { label: string; ink: string }>> = {
	idle: { label: "Idle", ink: "text-subtle" },
	running: { label: "Running", ink: "text-blue" },
	waiting_input: { label: "Ready", ink: "text-subtle" },
	waiting_approval: { label: "Waiting for approval", ink: "text-yellow" },
	interrupted: { label: "Interrupted", ink: "text-red" },
	hibernated: { label: "Hibernated", ink: "text-subtle" },
	queued: { label: "Queued", ink: "text-blue" },
};

export const AgentHighlightsCard = memo(function AgentHighlightsCard(opts: {
	open: boolean; onClose: () => void; agent: AgentInfo; thread?: AgentThreadState; swarmActive: boolean;
	onClearSwarmSettled: () => void; home?: string; projectTerminals?: readonly FloatingHighlightsTerminalItem[];
	onSelectTerminal?: (terminalId: string) => void; onNewProjectTerminal?: () => void;
	onKillTerminal?: (terminal: TerminalInfo) => void; onRestartTerminal?: (terminal: TerminalInfo) => void;
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void; onSelectDescendant: (selection: OrchestrationSelection) => void;
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onOrchestrationCommand?: (command: AgentOrchestrationCommand) => Promise<void>;
	mutationMeta: AgentMutationMeta; highlightsHudProps: Partial<FloatingHighlightsCardProps>;
	connected: boolean;
}) {
	return (
		<FloatingHighlightsCard
			open={opts.open}
			onClose={opts.onClose}
			orchestrationState={opts.thread?.orchestrationState}
			swarmActive={opts.swarmActive}
			onClearSwarmSettled={opts.onClearSwarmSettled}
			{...(opts.projectTerminals ? { terminals: opts.projectTerminals } : {})}
			{...(opts.home ? { home: opts.home } : {})}
			{...(opts.onSelectTerminal ? { onSelectTerminal: opts.onSelectTerminal } : {})}
			{...(opts.onNewProjectTerminal ? { onNewTerminal: opts.onNewProjectTerminal } : {})}
			{...(opts.onKillTerminal ? { onKillTerminal: opts.onKillTerminal } : {})}
			{...(opts.onRestartTerminal ? { onRestartTerminal: opts.onRestartTerminal } : {})}
			processes={opts.thread?.processes}
			{...(opts.agent.sessionId ? { agentSessionId: opts.agent.sessionId } : {})}
			{...(opts.thread?.entries ? { entries: opts.thread.entries } : {})}
			{...(opts.agent.projectKey ? { projectKey: opts.agent.projectKey } : {})}
			{...(opts.agent.projectName || opts.agent.cwd
				? { projectName: opts.agent.projectName ?? (opts.agent.cwd.split(/[\\/]/).filter(Boolean).at(-1) || opts.agent.cwd) }
				: {})}
			changedFiles={opts.changedFileItems}
			onSelectChangedFile={opts.onSelectChangedFile}
			onSelectDescendant={opts.onSelectDescendant}
			{...(opts.onStopTask ? { onStopTask: (target) => opts.onStopTask!(opts.agent.agentId, target) } : {})}
			{...(opts.onOrchestrationCommand ? { onOrchestrationCommand: opts.onOrchestrationCommand } : {})}
			mutationMeta={opts.mutationMeta}
			{...opts.highlightsHudProps}
			connected={opts.connected}
			className="max-lg:hidden"
		/>
	);
});

export function AgentDescendantOverlay(opts: {
	selection: OrchestrationSelection | null; agentId: string; thread?: AgentThreadState; swarmActive?: boolean; connected: boolean;
	onClose: () => void; onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onSteerWorker?: (workerId: string, message: string) => Promise<void>;
	onOrchestrationCommand?: (command: AgentOrchestrationCommand) => Promise<void>;
	mutationMeta?: AgentMutationMeta;
}) {
	if (!opts.selection) return null;
	return (
		<LiveOrchestrationInspector
			selection={opts.selection}
			fallbackOrchestrationState={opts.thread?.orchestrationState}
			swarmActive={Boolean(opts.swarmActive)}
			connected={opts.connected}
			onClose={opts.onClose}
			{...(opts.onStopTask ? { onStopTask: (target) => opts.onStopTask!(opts.agentId, target) } : {})}
			{...(opts.onSteerWorker ? { onSteerWorker: opts.onSteerWorker } : {})}
			{...(opts.onOrchestrationCommand ? { onOrchestrationCommand: opts.onOrchestrationCommand } : {})}
			{...(opts.mutationMeta ? { mutationMeta: opts.mutationMeta } : {})}
		/>
	);
}

export function buildAgentLiveComposerProps(opts: {
	agent?: AgentInfo; thread?: AgentThreadState; ctrl: AgentThreadController;
	onPrewarm?: (agentId: string) => void; compact: boolean;
}): Partial<ComposerDockProps> {
	const { agent, thread, ctrl, onPrewarm, compact } = opts;
	const isSpawning = isSpawningPhase(thread?.spawnPhase);
	return {
		sessionModes: agent?.sessionModes,
		...(agent?.botPermissionMode ? { botPermissionMode: agent.botPermissionMode } : {}),
		onToggleSwarm: ctrl.handleToggleSwarm,
		...(ctrl.responseLanguage ? { responseLanguage: ctrl.responseLanguage } : {}),
		...(ctrl.languageState.base ? { sessionDefaultLanguage: ctrl.languageState.base } : {}),
		sessionLanguagePinned: ctrl.languageState.pinned,
		onChangeResponseLanguage: !isSpawning ? ctrl.handleSelectLanguage : undefined,
		orchestrationState: thread?.orchestrationState, onOpenSwarmBoard: compact ? undefined : ctrl.handleOpenHighlights,
		contextUsage: agent?.contextUsage,
		onCompact: !isSpawning ? () => void ctrl.runCmd({ type: "compact" }) : undefined,
		compacting: ctrl.compacting,
		mutationMeta: ctrl.effectiveMutationMeta,
		onAbort: () => void ctrl.runCmd({ type: "abort" }),
		...(ctrl.agentId && onPrewarm ? { onPrewarm: () => onPrewarm(ctrl.agentId!) } : {}),
		canPrewarm: ctrl.canPrewarm, ...(ctrl.agentId ? { prewarmScopeKey: ctrl.agentId } : {}),
	};
}

export const AgentThreadTranscriptBody = memo(function AgentThreadTranscriptBody({
	node, home, agent, thread, connected, changedFileItems, projectTerminals, onSelectTerminal, onNewProjectTerminal,
	onKillTerminal, onRestartTerminal, onSelectChangedFile, highlightsOpen, onCloseHighlights,
	onAttach, onDetach, onLoadMore, onReadEntry, onCommand, onRespond, onStop, onStopTask, onArchive, onDelete,
	onOpenBrowser, onOpenShell, chatrooms, onSelectChatroom, telemetry, streamSource, mutationMeta, visibleOptimisticPrompts,
	scrollPinTrigger = 0, mountKey, surface = "agent", compact = false, hideHeader = false, renderInspector = true, onCommandError,
}: AgentThreadTranscriptBodyProps) {
	const isConversation = surface === "conversation";
	const resolvedStreamSource = useAgentStreamSource(streamSource);
	const agentId = agent.agentId;
	const liveThread = useAgentThread(resolvedStreamSource, node, agentId, thread);
	const isSpawning = isSpawningPhase(liveThread?.spawnPhase);

	useAttachLifecycle({ nodeId: node, agentId, connected, onAttach: (_n, id) => onAttach(id), onDetach: (_n, id) => onDetach(id) });

	const [localHighlightsOpen, setLocalHighlightsOpen] = useState(false);
	const [inspectedDescendant, setInspectedDescendant] = useState<OrchestrationSelection | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
	const setScrollContainer = useCallback((el: HTMLDivElement | null) => {
		scrollRef.current = el;
		setScrollEl(el);
	}, []);
	const contentRef = useRef<HTMLDivElement>(null);
	const prevAgentIdRef = useRef(agentId);

	useEffect(() => {
		if (prevAgentIdRef.current !== agentId) {
			prevAgentIdRef.current = agentId;
			setInspectedDescendant(null);
		}
	}, [agentId]);

	const entries = liveThread?.entries ?? EMPTY_ENTRIES;
	const fallbackStreamingMessages = liveThread?.streamingMessages ?? EMPTY_STREAMING_MESSAGES;
	const fallbackBashExecutions = liveThread?.bashExecutions ?? EMPTY_BASH_EXECUTIONS;
	const notices = liveThread?.notices ?? [];
	const pendingRequests = agent.pendingRequests ?? EMPTY_PENDING_REQUESTS;
	const resolvedApprovals = liveThread?.resolvedApprovals ?? EMPTY_RESOLVED_APPROVALS;
	const grouped = useMemo(() => groupTranscriptEntries(entries), [entries]);
	const hasVisibleEntries = useMemo(() => hasVisibleTranscriptItems(grouped), [grouped]);

	const stableRegionKey = mountKey ? `${node}:${mountKey}` : `${node}:${agentId}`;
	const { isDetached, hasUnread, scrollToBottom, handleStreamMutate } = useTranscriptScrollSync({
		scrollRef, contentRef, threadKey: stableRegionKey, anchorThreadKey: `${stableRegionKey}:${liveThread?.sessionId ?? agent.sessionId ?? ""}`,
		firstEntryId: entries[0]?.id ?? null, entryCount: entries.length,
		itemCount: grouped.length + visibleOptimisticPrompts.length + pendingRequests.length + resolvedApprovals.length,
		enabled: true, scrollPinTrigger,
	});

	const { loadingMore, showLoadingMore, loadingEntries, handleLoadMore, handleReadEntryAction } = useTranscriptEntryLoaders({
		firstEntryId: entries[0]?.id,
		onLoadMore: onLoadMore ? (beforeId) => onLoadMore(agentId, beforeId) : undefined,
		onReadEntry: onReadEntry ? (entryId) => onReadEntry(agentId, entryId) : undefined,
		onError: onCommandError,
	});

	const runCmd = useCallback(async (command: AgentCommand) => {
		onCommandError?.(undefined);
		try { await onCommand(agentId, command); } catch (failure) { onCommandError?.(errorMessage(failure)); }
	}, [agentId, onCommand, onCommandError]);
	const handleForkEntry = useCallback((entryId: string) => void runCmd({ type: "fork", entryId }), [runCmd]);
	const handleNavigateTreeEntry = useCallback((targetId: string) => void runCmd({ type: "navigate_tree", targetId }), [runCmd]);
	const handleRespondApproval = useCallback((requestId: string, response: AgentUIResponse) => onRespond(agentId, requestId, response), [agentId, onRespond]);

	const runState = liveThread?.runState ?? agent.runState;
	const running = isAgentRunningState(runState);
	const interrupted = !isSpawning && (runState === "interrupted" || Boolean(liveThread?.hostExit));
	const attaching = connected && !isSpawning && runState !== "hibernated" && liveThread?.spawnPhase === undefined && (liveThread === undefined || liveThread.hydrationState === "loading");
	const effectiveMutationMeta = mutationMeta ?? EMPTY_AGENT_MUTATION_META;
	const compacting = Boolean(liveThread?.compacting || effectiveMutationMeta.compactingSince);
	const { highlightsHudProps } = useResolvedAgentHud({ agent, thread: liveThread, telemetry, chatrooms, onSelectChatroom });
	const effectiveHighlightsOpen = highlightsOpen ?? localHighlightsOpen;
	const handleCloseHighlights = onCloseHighlights ?? (() => setLocalHighlightsOpen(false));
	const swarmActive = liveThread?.orchestrationState
		? liveThread.orchestrationState.swarmActive
		: Boolean(agent.sessionModes?.some((m) => m.trim().toLowerCase() === "swarm"));
	const handleOrchestrationCommand = useCallback(
		(command: AgentOrchestrationCommand) => onCommand(agentId, command),
		[agentId, onCommand],
	);
	const handleSteerWorker = useCallback(
		(workerId: string, message: string) => onCommand(agentId, { type: "orchestration", action: "worker_steer", workerId, message }),
		[agentId, onCommand],
	);
	const statusMeta = AGENT_STATUS_META[runState];

	const clearErrAnd = <A extends unknown[]>(fn: (...args: A) => Promise<void>) => async (...args: A) => {
		onCommandError?.(undefined);
		await fn(...args);
	};

	return (
		<>
			{!hideHeader && (
				<header className="flex h-10 shrink-0 items-center gap-2 border-b border-line bg-[var(--ws-inset,var(--color-page))] px-4 text-[12.5px]">
					<div className="flex min-w-0 flex-1 items-center gap-2">
						<StatusGlyph mark={agentMark({ ...agent, runState })} size={12} />
						<span className="truncate font-semibold text-ink" data-agent-title="">{agentLabel(agent)}</span>
						<span className={cx("shrink-0 text-[11.5px] font-medium", statusMeta.ink)}>{statusMeta.label}</span>
						<span className="min-w-0 truncate font-mono text-[11.5px] text-subtle" data-tip={agent.cwd}>{homePath(agent.cwd, home)}</span>
					</div>

					{!isSpawning && (
						<div className="ml-auto flex shrink-0 items-center gap-1">
							{onOpenBrowser && (
								<button type="button" disabled={!connected} onClick={() => onOpenBrowser(agent.agentId)} className={HEADER_ACTION_BTN} data-tip="Open BrowserTab for this agent" data-open-browser-tab="">
									<Icon name="globe" size={13} />Browser
								</button>
							)}
							{onOpenShell && (
								<button type="button" disabled={!connected} onClick={onOpenShell} className={HEADER_ACTION_BTN} data-tip="Open auxiliary ShellTab" data-open-shell-tab="">
									<Icon name="terminal" size={13} />Shell
								</button>
							)}
							<AgentOverflowMenu
								agent={agent} home={home} connected={connected} running={running} compacting={compacting}
								onCommand={clearErrAnd(onCommand)} onStop={clearErrAnd(onStop)}
								{...(onArchive ? { onArchive: clearErrAnd(onArchive) } : {})}
								{...(onDelete ? { onDelete } : {})}
								onError={(failure) => onCommandError?.(errorMessage(failure))}
							/>
						</div>
					)}
				</header>
			)}

			{interrupted && (
				<div
					className={isConversation ? "shrink-0 px-5 pb-2" : "shrink-0 border-b border-line bg-red/5 px-5 py-2.5"}
					{...(isConversation ? { "data-conversation-interrupted": "" } : { "data-agent-interrupted": "" })}
				>
					<div className="mx-auto w-full max-w-[720px] xl:max-w-[820px] 2xl:max-w-[900px] min-[1920px]:max-w-[980px]">
						<Callout tone="red" title={isConversation ? "Conversation worker exited unexpectedly" : "Agent worker exited unexpectedly (interrupted)"}>
							<div className={cx("flex flex-wrap items-center justify-between gap-2", isConversation ? "text-[13px]" : "text-[12.5px]")}>
								<span>
									{isConversation ? (
										"Send a message or click Continue to resume."
									) : (
										<>
											{liveThread?.hostExit
												? `Worker exited${liveThread.hostExit.code !== null ? ` with code ${liveThread.hostExit.code}` : ""}${liveThread.hostExit.signal ? ` (${liveThread.hostExit.signal})` : ""}. `
												: ""}
											Pending tool calls were not auto-replayed to protect against duplicate side effects.
										</>
									)}
								</span>
								<button
									type="button"
									disabled={!connected}
									onClick={() => void runCmd({ type: "prompt", message: "Continue" })}
									className={cx(BUTTON.primary, "h-7 px-3 text-[12px]")}
									{...(!isConversation ? { "data-agent-continue": "" } : {})}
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
					{!compact && (
						<div
							aria-hidden="true"
							data-stream-fade-top=""
							className="pointer-events-none absolute inset-x-0 top-0 z-[1] h-5 bg-gradient-to-b from-[var(--ws-inset,var(--color-page))] to-transparent"
						/>
					)}
					<div
						ref={setScrollContainer}
						className={cx(
							"min-h-0 flex-1 overflow-y-auto select-text",
							isConversation
								? "px-5 pt-5 pb-8"
								: compact
									? "px-3 py-3"
									: cx("pt-6 pb-10 pl-5 duration-[180ms] ease-(--ease-standard) motion-reduce:transition-none lg:transition-[padding-right]", effectiveHighlightsOpen ? "inspector-safe-stream" : "pr-5"),
						)}
						{...(isConversation ? { "data-conversation-stream": "" } : { "data-agent-stream": "" })}
					>
						<div ref={contentRef} className={cx("mx-auto flex w-full flex-col", isConversation ? "max-w-[720px] gap-2.5 xl:max-w-[820px] 2xl:max-w-[900px] min-[1920px]:max-w-[980px]" : compact ? "gap-2" : "max-w-[720px] gap-3 xl:max-w-[820px] 2xl:max-w-[900px] min-[1920px]:max-w-[980px]")}>
							{liveThread?.hasMoreBefore && entries.length > 0 && onLoadMore && (
								<LoadEarlierEntriesButton
									disabled={!connected || loadingMore}
									showLoading={showLoadingMore}
									onClick={() => void handleLoadMore()}
									{...(!isConversation ? { dataAttr: "data-agent-load-more" } : {})}
								/>
							)}

							<AgentLiveStreamRegion
								key={stableRegionKey}
								streamSource={resolvedStreamSource}
								scrollEl={scrollEl}
								node={node}
								agentId={agent.agentId}
								cwd={agent.cwd}
								surface={surface}
								grouped={grouped}
								hasVisibleEntries={hasVisibleEntries}
								visibleOptimisticPrompts={visibleOptimisticPrompts}
								loadedEntries={liveThread?.loadedEntries}
								loadingEntries={loadingEntries}
								fallbackStreamingMessages={fallbackStreamingMessages}
								fallbackBashExecutions={fallbackBashExecutions}
								running={running}
								connected={connected}
								compact={compact}
								attaching={attaching}
								emptyMessage={
									isConversation
										? runState === "hibernated"
											? "This conversation is hibernated. Send a message below to wake it."
											: "Send a message below to begin."
										: runState === "hibernated"
											? "This session is hibernated at 0 MB RAM. Send a prompt below to wake it."
											: "Send a prompt below to start working with this agent."
								}
								pendingWakingLabel={isConversation ? "Waking conversation…" : "Waking agent…"}
								pendingThinkingLabel="Thinking…"
								{...(handleReadEntryAction ? { onReadEntry: handleReadEntryAction } : {})}
								onFork={handleForkEntry}
								onNavigateTree={handleNavigateTreeEntry}
								onStreamMutate={handleStreamMutate}
								pendingRequests={pendingRequests}
								resolvedApprovals={resolvedApprovals}
								{...(liveThread?.spawnPhase ? { spawnPhase: liveThread.spawnPhase } : {})}
								lastRollback={effectiveMutationMeta.lastRollback}
								onRespond={handleRespondApproval}
							/>

							{notices.map((n) => <Callout key={n.id} tone={n.tone === "error" ? "red" : undefined} title={n.title}>{n.message}</Callout>)}
						</div>
					</div>
					{!compact && (
						<div
							aria-hidden="true"
							data-stream-fade-bottom=""
							className="pointer-events-none absolute inset-x-0 bottom-0 z-[1] h-8 bg-gradient-to-t from-[var(--ws-inset,var(--color-page))] to-transparent"
						/>
					)}
					<JumpToBottomChip visible={isDetached} hasUnread={hasUnread} onClick={() => scrollToBottom()} />
				</div>
				{renderInspector && !compact && !isConversation && (
					<AgentHighlightsCard
						open={effectiveHighlightsOpen} onClose={handleCloseHighlights} agent={agent} thread={liveThread}
						swarmActive={swarmActive} onClearSwarmSettled={() => void runCmd({ type: "orchestration", action: "board_clear" })}
						home={home} projectTerminals={projectTerminals} onSelectTerminal={onSelectTerminal}
						onNewProjectTerminal={onNewProjectTerminal} onKillTerminal={onKillTerminal} onRestartTerminal={onRestartTerminal}
						changedFileItems={changedFileItems} onSelectChangedFile={onSelectChangedFile} onSelectDescendant={setInspectedDescendant}
						onStopTask={onStopTask} onOrchestrationCommand={handleOrchestrationCommand} mutationMeta={effectiveMutationMeta} highlightsHudProps={highlightsHudProps} connected={connected}
					/>
				)}
				{renderInspector && !isConversation && (
					<AgentDescendantOverlay
						selection={inspectedDescendant} agentId={agent.agentId} thread={liveThread} swarmActive={swarmActive} connected={connected}
						onClose={() => setInspectedDescendant(null)} onStopTask={onStopTask} onSteerWorker={handleSteerWorker}
						onOrchestrationCommand={handleOrchestrationCommand} mutationMeta={effectiveMutationMeta}
					/>
				)}
			</div>
		</>
	);
});

export function AgentThreadView(props: AgentThreadViewProps) {
	const {
		node, nodeName, home, agent, thread, connected, clientRole, providers = [], changedFileItems, projectTerminals,
		onSelectTerminal, onNewProjectTerminal, onKillTerminal, onRestartTerminal,
		onSelectChangedFile, onConnectProvider, onReadContextDetails, onPrewarm, onStopTask,
		surfaceChips, onDismissSurfaceChip, onConsumeSurfaceChips, onSelectSurfaceChip, streamSource, surface = "agent", header, draft, toolsBar,
		composerDisabled, composerPlaceholder, composerError, onDismissComposerError, composerClassName,
		compact = false, hideHeader = false, mountKey, storeOwnedOptimistic = false,
	} = props;
	const isConversation = surface === "conversation";
	const isDraft = !agent;
	const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
	const composerRef = useRef<ComposerDockHandle>(null);
	const [inspectedContextCategory, setInspectedContextCategory] = useState<AgentContextCategory | null>(null);
	const resolvedStreamSource = useAgentStreamSource(streamSource);
	const liveThread = useAgentThread(resolvedStreamSource, node, agent?.agentId, thread);
	const ctrl = useAgentThreadController({
		...props,
		thread: liveThread,
		active: Boolean(agent),
		resetDraftOnSwitch: true,
		slashCommandKind: isConversation ? "conversation" : "agent",
		enableFilePaths: !isConversation,
		storeOwnedOptimistic,
		composerRef,
	});
	const streamTarget = useMemo(
		() => (resolvedStreamSource && ctrl.agentId ? { source: resolvedStreamSource, node, agentId: ctrl.agentId } : null),
		[ctrl.agentId, node, resolvedStreamSource],
	);

	const draftOptimisticPrompt = draft?.optimisticPrompt;
	const onConsumeDraftOptimisticPrompt = draft?.onConsumeOptimisticPrompt;
	useEffect(() => {
		if (!agent || !draftOptimisticPrompt) return;
		onConsumeDraftOptimisticPrompt?.();
		if (!ctrl.usesStoreOptimistic) {
			ctrl.setLocalOptimisticPrompts((prev) =>
				prev.some((item) => item.id === draftOptimisticPrompt.id)
					? prev
					: [
							...prev,
							{
								id: draftOptimisticPrompt.id,
								agentId: agent.agentId,
								text: draftOptimisticPrompt.text,
								imageCount: 0,
								baselineLastEntryId: null,
								waking: true,
								settled: true,
							},
						],
			);
		}
	}, [agent, ctrl.setLocalOptimisticPrompts, ctrl.usesStoreOptimistic, draftOptimisticPrompt, onConsumeDraftOptimisticPrompt]);

	const resolveMarkdownFile = useWorkspaceFileResolver(!isConversation, agent?.cwd, ctrl.resolvedAgentFilePaths, ctrl.recentFilePaths);

	if (!agent && !draft) {
		return <div className="flex flex-1 items-center justify-center p-8 text-[13px] text-subtle" data-agent-missing="">Agent session is not available on {nodeName}.</div>;
	}

	const activeError = composerError ?? ctrl.commandError;
	const clearActiveError = () => {
		onDismissComposerError?.();
		ctrl.setCommandError(undefined);
	};

	const persistDraftPref = (update: Parameters<typeof saveLastSelection>[0]) => {
		ctrl.setModelPrefs((cur) => saveLastSelection(update, cur));
	};
	const handleDraftSelectModel = draft?.onSelectModel
		? (nextProvider: string, nextModelId: string, nextServiceTier?: ServiceTier, nextThinking?: AgentThinkingLevel) => {
				persistDraftPref({
					provider: nextProvider,
					modelId: nextModelId,
					...(nextServiceTier !== undefined && nextServiceTier !== (draft.serviceTier ?? "standard") ? { serviceTier: nextServiceTier } : {}),
					...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
				});
				draft.onSelectModel?.(nextProvider, nextModelId, nextServiceTier, nextThinking);
			}
		: undefined;
	const handleDraftThinkingChange = draft?.onThinkingChange
		? (level: AgentThinkingLevel) => {
				persistDraftPref({ thinking: level });
				draft.onThinkingChange?.(level);
			}
		: undefined;
	const handleDraftChangeServiceTier = draft?.onChangeServiceTier
		? (tier: ServiceTier) => {
				persistDraftPref({ serviceTier: tier });
				return draft.onChangeServiceTier?.(tier);
			}
		: undefined;

	const handleSubmit = (payload: ComposerSubmitPayload) => {
		if (!isDraft) return ctrl.submitAgentPrompt(payload);
		if (!draft?.onSubmit) return;
		ctrl.setCommandError(undefined);
		return draft.onSubmit(payload, {
			restoreDraft: (text) => composerRef.current?.restoreDraft(text),
			setError: (message) => ctrl.setCommandError(message),
			focusInput: () => composerTextareaRef.current?.focus(),
		});
	};

	const resolvedServiceTier = isDraft ? draft?.serviceTier : ctrl.hud.resolvedServiceTier;
	const resolvedOnChangeServiceTier = isDraft ? handleDraftChangeServiceTier : ctrl.hud.resolvedOnChangeServiceTier;
	const rootAttrs = isConversation
		? { "data-conversation-canvas": "", "data-conversation-id": agent?.agentId ?? "draft", ...(node ? { "data-conversation-node-id": node } : {}) }
		: agent
			? { "data-agent-thread": agent.agentId, "data-agent-status": ctrl.runState, "aria-label": agentLabel(agent) }
			: {};

	return (
		<AgentStreamTargetProvider value={streamTarget}>
			<MarkdownFileResolverContext.Provider value={resolveMarkdownFile}>
			<div className="flex min-h-0 min-w-0 flex-1 bg-[var(--ws-inset,var(--color-page))] text-ink" {...rootAttrs}>
				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					{header}
					<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
						{agent ? (
							<>
								<AgentThreadTranscriptBody
									{...props}
									agent={agent}
									thread={liveThread}
									home={home}
									surface={surface}
									highlightsOpen={ctrl.effectiveHighlightsOpen}
									onCloseHighlights={ctrl.handleCloseHighlights}
									telemetry={ctrl.hud.resolvedTelemetry}
									mutationMeta={ctrl.effectiveMutationMeta}
									visibleOptimisticPrompts={ctrl.visibleOptimisticPrompts}
									scrollPinTrigger={ctrl.scrollPinTrigger}
									{...(mountKey ? { mountKey } : {})}
									compact={compact}
									hideHeader={hideHeader || Boolean(header)}
									renderInspector={false}
									onCommandError={ctrl.setCommandError}
								/>
								{!compact && !isConversation && (
									<AgentHighlightsCard
										open={ctrl.effectiveHighlightsOpen} onClose={ctrl.handleCloseHighlights} agent={agent} thread={liveThread}
										swarmActive={ctrl.swarmActive} onClearSwarmSettled={ctrl.handleClearSwarmSettled}
										home={home} projectTerminals={projectTerminals} onSelectTerminal={onSelectTerminal}
										onNewProjectTerminal={onNewProjectTerminal} onKillTerminal={onKillTerminal} onRestartTerminal={onRestartTerminal}
										changedFileItems={changedFileItems} onSelectChangedFile={onSelectChangedFile} onSelectDescendant={ctrl.setInspectedDescendant}
										onStopTask={onStopTask} onOrchestrationCommand={ctrl.handleOrchestrationCommand} mutationMeta={ctrl.effectiveMutationMeta} highlightsHudProps={ctrl.hud.highlightsHudProps} connected={connected}
									/>
								)}
							</>
						) : (
							<div
								className="min-h-0 flex-1 overflow-y-auto px-5 pt-6 pb-10 select-text"
								{...(isConversation ? { "data-conversation-stream": "" } : {})}
							>
								<div className="mx-auto flex w-full max-w-[720px] flex-col gap-3 xl:max-w-[820px] 2xl:max-w-[900px] min-[1920px]:max-w-[980px]">
									{draft?.content}
								</div>
							</div>
						)}
					</div>

					<div className={cx("shrink-0 bg-[var(--ws-inset,var(--color-page))]", compact ? "px-3 pt-1.5 pb-3" : "px-5 pt-1 pb-5")}>
						{activeError && (
							<div className={cx("mx-auto mb-2 w-full", !compact && "max-w-[720px] xl:max-w-[820px] 2xl:max-w-[900px] min-[1920px]:max-w-[980px]")}>
								<ComposerAlertBanner
									message={activeError}
									onDismiss={clearActiveError}
									dataAttr={isConversation ? { "data-conversation-error": "" } : { "data-agent-command-error": "" }}
								/>
							</div>
						)}
						<ComposerDock
							surface={surface}
							textareaRef={composerTextareaRef}
							composerRef={composerRef}
							resetKey={ctrl.agentId ?? "draft"}
							nodeId={node}
							providers={providers}
							provider={isDraft ? draft?.provider : agent.provider}
							modelId={isDraft ? draft?.modelId : agent.model}
							onSelectModel={isDraft ? handleDraftSelectModel : ctrl.handleSelectModel}
							canManageProviders={clientRole === "admin"}
							onConnectProvider={onConnectProvider}
							thinking={isDraft ? draft?.thinking : isThinkingLevel(agent.thinking) ? agent.thinking : undefined}
							onThinkingChange={isDraft ? handleDraftThinkingChange : ctrl.handleSelectThinking}
							{...(isDraft && draft?.responseLanguage ? { responseLanguage: draft.responseLanguage } : {})}
							{...(isDraft && draft?.onChangeResponseLanguage ? { onChangeResponseLanguage: draft.onChangeResponseLanguage } : {})}
							{...(agent ? buildAgentLiveComposerProps({ agent, thread: liveThread, ctrl, onPrewarm, compact }) : {})}
							{...(agent ? { onSelectContextCategory: setInspectedContextCategory } : {})}
							{...(surfaceChips ? { surfaceChips } : {})}
							{...(onDismissSurfaceChip ? { onDismissSurfaceChip } : {})}
							{...(onConsumeSurfaceChips ? { onConsumeSurfaceChips } : {})}
							{...(onSelectSurfaceChip ? { onSelectSurfaceChip } : {})}
							filePaths={isConversation ? [] : ctrl.resolvedAgentFilePaths}
							{...(!isConversation && ctrl.recentFilePaths && ctrl.recentFilePaths.length > 0 ? { recentFilePaths: ctrl.recentFilePaths } : {})}
							filePathsLoading={isConversation ? false : ctrl.agentFilesLoading}
							availableCommands={ctrl.resolvedCommands}
							slashCommandKind={isConversation ? "conversation" : "agent"}
							showHudStrip={isConversation ? Boolean(agent) : !compact}
							toolsBar={toolsBar}
							running={ctrl.running}
							sending={isDraft ? Boolean(draft?.sending) : false}
							disabled={composerDisabled ?? !connected}
							placeholder={composerPlaceholder}
							onSubmit={handleSubmit}
							modelPreferences={ctrl.modelPrefs}
							onModelPreferencesChange={ctrl.setModelPrefs}
							compact={compact}
							{...(!isDraft && ctrl.hud.resolvedTelemetry !== undefined ? { telemetry: ctrl.hud.resolvedTelemetry } : {})}
							{...(resolvedServiceTier !== undefined ? { serviceTier: resolvedServiceTier } : {})}
							{...(resolvedOnChangeServiceTier ? { onChangeServiceTier: resolvedOnChangeServiceTier } : {})}
							className={composerClassName ?? (compact ? "max-w-none" : undefined)}
						/>
					</div>
				</div>

				{!isConversation && agent && (
					<AgentDescendantOverlay
						selection={ctrl.inspectedDescendant} agentId={agent.agentId} thread={liveThread} swarmActive={ctrl.swarmActive} connected={connected}
						onClose={() => ctrl.setInspectedDescendant(null)} onStopTask={onStopTask} onSteerWorker={ctrl.handleSteerWorker}
						onOrchestrationCommand={ctrl.handleOrchestrationCommand} mutationMeta={ctrl.effectiveMutationMeta}
					/>
				)}
				{agent && (
					<ContextDetailsDialog
						open={inspectedContextCategory !== null}
						initialCategory={inspectedContextCategory ?? "systemPrompt"}
						onOpenChange={(nextOpen) => {
							if (!nextOpen) setInspectedContextCategory(null);
						}}
						agent={agent}
						thread={liveThread}
						telemetry={ctrl.hud.resolvedTelemetry}
						contextUsage={agent.contextUsage}
						connected={connected}
						{...(onReadContextDetails ? { onReadContextDetails: (cat) => onReadContextDetails(agent.agentId, cat) } : {})}
					/>
				)}
			</div>
			</MarkdownFileResolverContext.Provider>
		</AgentStreamTargetProvider>
	);
}
