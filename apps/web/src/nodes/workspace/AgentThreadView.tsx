import {
	measureElement as defaultMeasureElement,
	observeElementOffset as defaultObserveElementOffset,
	elementScroll,
	useVirtualizer,
} from "@tanstack/react-virtual";
import { Ellipsis, GitBranch, GitFork, Image as ImageIcon, X } from "lucide-react";
import {
	type ChangeEvent,
	type FormEvent,
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { CodeDiffViewer } from "../../components/CodeDiffViewer";
import { Icon, uiIcon } from "../../components/icons";
import { KeycapGroup } from "../../components/Keycap";
import { Markdown, MarkdownFileResolverContext } from "../../components/Markdown";
import { QuestionSlip } from "../../components/QuestionSlip";
import { StreamingMarkdown } from "../../components/StreamingMarkdown";
import { Badge, Button, Callout, Checkbox, cn, IconButton, Input, Textarea } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { useCopyFeedback } from "../../lib/clipboard";
import { parseEpochMs } from "../../lib/epoch";
import { formatDateTime } from "../../lib/format";
import { classifyImageContent } from "../../lib/safe-image";
import { useReadAtEnd } from "../agentReads";
import { NodeRequestError } from "../channel";
import {
	type AgentThreadState,
	agentLabel,
	homePath,
	isSpawningPhase,
	type NodesClient,
	type NodeView,
	type OptimisticUserPrompt,
	reconcileOptimisticPromptsWithEntries,
	type SpawnPhase,
	type StreamingBashState,
	type StreamingMessageState,
} from "../client";
import {
	type AgentAttachEntry,
	type AgentCommand,
	type AgentContextCategory,
	type AgentContextDetailsResult,
	type AgentImage,
	type AgentInfo,
	type AgentOrchestrationCommand,
	type AgentRunState,
	type AgentSignal,
	type AgentStopTaskResult,
	type AgentThinkingLevel,
	type AgentUIResponse,
	type AttentionItem,
	type ClientRole,
	isAgentSandboxState,
	type OrchestrationStateSnapshot,
	type OversizedSessionEntryStub,
	type PendingAgentUIRequest,
	type ServiceTier,
	type SessionEntryRecord,
	type StopTaskTarget,
	sanitize,
	type TerminalInfo,
} from "../contract";
import { loadFilePathsSWR } from "../file-list-cache";
import type { NodeFiles } from "../files";
import { agentQuestionItemId, hasOwnTypedAnswerWords, useMessageDrafts } from "../message-drafts";
import { useShownThread } from "../onScreen";
import { type AgentMutationMeta, EMPTY_AGENT_MUTATION_META, type ResolvedApprovalRecord } from "../optimistic-ledger";
import type { LocalDesktopNodeIdentity } from "../chrome/folderPickerWiring";
import { useOptionalWorkspaceRuntime } from "../runtime";
import type { LostAttentionItem } from "../useAttention";
import { AgentBoardView } from "./AgentBoardView";
import { AgentBotAssignmentItems, type AgentBotAssignmentProps, AgentOwnerMenu } from "./AgentBotMenu";
import {
	type AgentStreamSource,
	AgentStreamTargetProvider,
	useAgentStream,
	useAgentStreamSource,
	useAgentThread,
	useOptionalTargetAgentStream,
} from "./AgentStreamContext";
import { type AskUserAgentQuestionStatus, AskUserCard } from "./AskUserCard";
import { AttentionQuestion } from "./AttentionQuestion";
import { CollaborationStrip } from "./CollaborationStrip";
import {
	ComposerAlertBanner,
	ComposerDock,
	type ComposerDockHandle,
	type ComposerDockProps,
	type ComposerSubmitPayload,
	type HarnessSlashCommand,
} from "./ComposerDock";
import { type BotCatalogEntry, createBotNameLookup, deriveAgentActor, isBotControlledAgent } from "./cloudCollaboration";
import type { CollaborationPeer } from "./collaboration";
import { DOCKED_ACTIONS, DOCKED_BODY, DockedPending, DockedWorklog } from "./DockedWorklog";
import {
	FloatingHighlightsCard,
	type FloatingHighlightsCardProps,
	type FloatingHighlightsChangedFile,
	type FloatingHighlightsDiffStat,
	type FloatingHighlightsTerminalItem,
} from "./FloatingHighlightsCard";
import { ContextDetailsDialog } from "./hud/ContextDetailsDialog";
import { JumpToBottomChip } from "./JumpToBottomChip";
import { MessageContextChips } from "./MessageContextChips";
import { type HarnessModelProvider, isThinkingLevel, saveLastSelection } from "./modelPreferences";
import { OrchestrationInspector } from "./OrchestrationInspector";
import { type OrchestrationSelection, parseOrchestrationView, resolveLiveOrchestrationSelection } from "./orchestration";
import { extractRunReceipt, type RunReceipt, RunReceiptBar } from "./RunTimeline";
import { type SandboxStatusData, SandboxStatusPill } from "./SandboxStatusPill";
import { agentMark, StatusGlyph, WorkingRing } from "./status";
import { parseSurfaceContextPrefix, type SurfaceContextChip } from "./surfaceContext";
import {
	type AgentThreadController,
	type ComposerServiceTierProp,
	type ComposerTelemetryProp,
	errorMessage,
	type HighlightsChatroomsProp,
	isAgentRunningState,
	LoadEarlierEntriesButton,
	useAgentThreadController,
	useAttachLifecycle,
	useResolvedAgentHud,
	useTranscriptEntryLoaders,
	useTranscriptScrollSync,
	useWorkspaceFileResolver,
} from "./threadCanvasHooks";
import { useDelayedPending } from "./useDelayedPending";
import { isUserAttachEntry, parseUserEntryMedia, type UserPromptImage } from "./userEntryMedia";
import {
	type ApprovalResolutionItem,
	type AssistantProseItem,
	collectWorklogKeys,
	groupTranscriptEntries,
	hasVisibleTranscriptItems,
	StreamingBashBlock,
	StreamingThinkingBlock,
	type TranscriptGroupItem,
	type WorklogBlock,
	WorklogGroupView,
	type WorklogLiveActivity,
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
	changedFilesTruncated?: boolean;
	worktreeDiffStat?: FloatingHighlightsDiffStat;
	onOpenCodeChanges?: () => void;
	localNodeIdentity?: LocalDesktopNodeIdentity;
	nodeView?: NodeView;
	nodesClient?: NodesClient | null;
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
	/** Ends the notice of a restart without waking the agent; absent when the node is too old for it. */
	onDismissInterruption?: (agentId: string) => Promise<void>;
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
	bots?: readonly BotCatalogEntry[];
	/** Owner pill / `⋯` menu Bot assignment controller (top-bar owner menu). */
	assignment?: AgentBotAssignmentProps;
	/** Navigate to a collaborating peer session/agent when the host supports it. */
	onSelectPeer?: (peer: CollaborationPeer) => void;
	/** Optional live attention items override (defaults to `WorkspaceRuntime.attention.items`). */
	attentionItems?: readonly AttentionItem[];
	/** Optional lost attention entries override (defaults to `WorkspaceRuntime.attention.lost`). */
	lostAttention?: readonly LostAttentionItem[];
	/** Optional forget handler override (defaults to `WorkspaceRuntime.attention.forget`). */
	onForgetAttention?: (itemId: string) => void;
}

export function loadFilePathsCached(files: NodeFiles, root: string, home?: string): Promise<string[]> {
	return loadFilePathsSWR(files, root, home ? { home } : undefined);
}

const isOversizedStub = (entry: AgentAttachEntry): entry is OversizedSessionEntryStub => "oversized" in entry && entry.oversized === true;
const formatBytes = (size: number) =>
	size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / (1024 * 1024)).toFixed(2)} MiB`;

const APPROVAL_BTN_PRESS =
	"transition-[background-color,border-color,color,scale] duration-(--dur-press) ease-(--ease-out-cubic) active:scale-[var(--scale-press)] motion-reduce:transition-none";

function ApprovalOutcomeGlyph({ tone, animate = true }: { tone: ResolvedApprovalRecord["outcomeTone"]; animate?: boolean }) {
	const stroke = tone === "positive" ? "var(--color-green-glyph)" : tone === "negative" ? "var(--color-red-glyph)" : "var(--color-subtle)";
	return (
		<svg
			width="14"
			height="14"
			viewBox="0 0 16 16"
			fill="none"
			stroke={stroke}
			strokeWidth={1.8}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0"
		>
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
			className={cn("flex min-h-7 items-center gap-2 px-2.5 py-1.5 text-meta", className)}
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
				<span className="hidden min-w-0 truncate font-mono text-meta text-subtle sm:inline" data-approval-summary="">
					{summary}
				</span>
			)}
			{note && (
				<span className="min-w-0 truncate text-meta italic text-subtle" data-approval-note="">
					“{note}”
				</span>
			)}
			{syncing && (
				<span className="ml-auto shrink-0 text-meta text-subtle" data-approval-syncing="">
					Syncing…
				</span>
			)}
		</div>
	);
});

export interface ApprovalCardProps {
	nodeId?: string;
	agentId: string;
	request?: PendingAgentUIRequest;
	resolved?: ResolvedApprovalRecord;
	entryId?: string;
	persisted?: boolean;
	rollbackError?: string;
	botControlled?: boolean;
	connected?: boolean;
	attentionItems?: readonly AttentionItem[];
	lostAttention?: readonly LostAttentionItem[];
	onForgetAttention?: (itemId: string) => void;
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

export function ApprovalCard({
	nodeId,
	agentId,
	request,
	resolved,
	entryId,
	persisted = false,
	rollbackError,
	botControlled = false,
	connected = true,
	attentionItems,
	lostAttention,
	onForgetAttention,
	onRespond,
}: ApprovalCardProps) {
	const drafts = useMessageDrafts();
	const runtime = useOptionalWorkspaceRuntime();
	const effectiveAttentionItems = attentionItems ?? runtime?.attention.items;
	const effectiveLostAttention = lostAttention ?? runtime?.attention.lost;
	const effectiveForgetAttention = onForgetAttention ?? runtime?.attention.forget;
	const effectiveRequest = request ?? resolved?.pendingSnapshot;
	const requestId = request?.id ?? resolved?.requestId ?? "";
	const method = effectiveRequest?.method ?? resolved?.method ?? "confirm";
	const prefill = effectiveRequest?.method === "editor" ? (effectiveRequest.prefill ?? "") : undefined;
	const agentQuestionRecord =
		botControlled && effectiveRequest?.method === "ask_user"
			? effectiveAttentionItems?.find(
					(item) =>
						item.kind === "agent_question" &&
						item.agent?.agentId === agentId &&
						item.agent?.requestId === requestId,
				)
			: undefined;
	const lostAgentQuestion =
		botControlled && requestId
			? effectiveLostAttention?.find(
					(entry) =>
						entry.item.kind === "agent_question" &&
						entry.item.agent?.agentId === agentId &&
						entry.item.agent?.requestId === requestId,
				)
			: undefined;
	const agentQuestionStatus: AskUserAgentQuestionStatus | undefined =
		botControlled && effectiveRequest?.method === "ask_user"
			? !connected
				? { label: "Machine offline", tone: "neutral", readOnly: true, state: "offline" }
				: agentQuestionRecord?.state === "answered"
					? { label: "Sending", tone: "blue", readOnly: true, state: "answered" }
					: agentQuestionRecord?.state === "open"
						? { label: "Waits for you", tone: "yellow", readOnly: false, state: "open" }
						: { label: "With the Bot", tone: "blue", readOnly: false, state: "with_bot" }
			: undefined;

	const [inputValue, setInputValue] = useState(prefill ?? "");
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
			if (agentId) drafts?.answers.remove(agentId, requestId);
		} catch (failure) {
			if (failure instanceof NodeRequestError && (failure.code === "not_found" || failure.code === "already_answered")) {
				// A second answer returning not_found or already_answered counts as done (`design.md` §A).
				// For a Bot-controlled Agent's ask_user, preserve own words to `("attention", itemId)` before deleting the agent draft.
				if (agentId && drafts) {
					const existing = drafts.answers.read(agentId, requestId);
					if (botControlled && effectiveRequest?.method === "ask_user" && existing && hasOwnTypedAnswerWords(existing.answers)) {
						const targetItemId =
							agentQuestionRecord?.itemId ??
							(nodeId ? await agentQuestionItemId(nodeId, agentId, requestId).catch(() => undefined) : undefined);
						if (targetItemId) {
							drafts.answers.preserveBotQuestionDraft(
								agentId,
								requestId,
								targetItemId,
								existing,
								effectiveRequest.payload.questions,
							);
						} else {
							drafts.answers.remove(agentId, requestId);
						}
					} else {
						drafts.answers.remove(agentId, requestId);
					}
				}
			} else {
				setError(errorMessage(failure));
				setRollbackNudge(true);
			}
		} finally {
			setSubmitting(false);
		}
	};

	const renderButton = (spec: ApprovalChoiceSpec, key?: string) => (
		<Button
			key={key ?? `${spec.dataAttr}:${spec.dataValue ?? ""}`}
			type={spec.type ?? "button"}
			variant={spec.variant === "primary" ? "default" : spec.variant === "quiet" ? "ghost" : "secondary"}
			disabled={busy}
			onClick={spec.response ? () => void submit(spec.response!) : undefined}
			className={cn(spec.danger && "text-red", APPROVAL_BTN_PRESS)}
			{...{ [spec.dataAttr]: spec.dataValue ?? "" }}
		>
			{spec.label}
		</Button>
	);

	const renderActions = (choices: readonly ApprovalChoiceSpec[], rowClass = "flex flex-wrap gap-2") => (
		<div className={rowClass}>
			{choices.map((spec, idx) => renderButton(spec, `${spec.dataAttr}:${spec.dataValue ?? idx}`))}
			{renderButton({ label: "Cancel", dataAttr: "data-approval-cancel", response: { cancelled: true }, variant: "quiet" })}
		</div>
	);

	const renderNoteInput = (placeholder: string, ariaLabel: string, dataAttr: string) => (
		<Input
			type="text"
			value={note}
			onChange={(e) => setNote(e.target.value)}
			placeholder={placeholder}
			disabled={busy}
			aria-label={ariaLabel}
			{...{ [dataAttr]: "" }}
		/>
	);

	const handleValueChange = (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
		dirtyRef.current = true;
		setInputValue(event.target.value);
	};
	const handleValueSubmit = (event: FormEvent) => {
		event.preventDefault();
		void submit({ value: inputValue });
	};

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
							<div className="border-b border-red/25 bg-red-soft px-3.5 py-2 text-meta text-red">{req.payload.lintError}</div>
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
									{req.payload.tool && <Badge>{req.payload.tool}</Badge>}
									{req.payload.existed === false && <Badge variant="green">new file</Badge>}
								</>
							}
							maxHeight="26rem"
						/>
						{displayError && (
							<div role="alert" className="border-t border-red/25 bg-red-soft px-3.5 py-2 text-meta text-red" data-approval-error="">
								{displayError}
							</div>
						)}
						<div className="space-y-2 border-t border-line bg-sidebar/45 px-3.5 py-2.5">
							<Input
								type="text"
								value={note}
								onChange={(e) => setNote(e.target.value)}
								placeholder="Optional review note…"
								disabled={busy}
								aria-label="Diff review note"
								data-diff-review-note=""
							/>
							<div className="flex items-center justify-between gap-2" data-diff-actions="">
								<Button
									type="button"
									variant="ghost"
									size="sm"
									disabled={busy}
									onClick={() => void submit({ choice: "reject", ...notePayload })}
									data-diff-reject=""
									className={cn("text-red hover:bg-red-soft", APPROVAL_BTN_PRESS)}
								>
									Reject
								</Button>
								<Button
									type="button"
									variant="default"
									size="sm"
									disabled={busy}
									onClick={() => void submit({ choice: "apply", ...notePayload })}
									data-diff-apply=""
									className={cn("gap-2 pl-3 pr-2", APPROVAL_BTN_PRESS)}
								>
									<span>Apply</span>
									<span className="hidden sm:inline-flex" data-diff-apply-keys="">
										<KeycapGroup tone="solid" keys={["cmd", "enter"]} />
									</span>
								</Button>
							</div>
						</div>
					</div>
				);

			case "findings_picker":
				return (
					<div className="space-y-2.5" data-card-findings-picker="">
						{req.payload.title && req.payload.title !== req.title && <p className="text-talk text-muted">{req.payload.title}</p>}
						<ul className="max-h-72 space-y-1.5 overflow-y-auto">
							{req.payload.findings.map((finding) => {
								const checked = selectedFindings.includes(finding.id);
								return (
									<li
										key={finding.id}
										className={cn(
											"rounded-sm border px-3 py-2 transition-colors",
											checked ? "border-ink/45 bg-soft" : "border-line bg-page hover:border-line-strong hover:bg-sidebar/55",
										)}
									>
										<label className="flex cursor-pointer items-start gap-2.5">
											<Checkbox
												checked={checked}
												disabled={busy}
												onCheckedChange={() =>
													setSelectedFindings((prev) =>
														prev.includes(finding.id) ? prev.filter((id) => id !== finding.id) : [...prev, finding.id],
													)
												}
												className="mt-0.5"
												data-finding-checkbox={finding.id}
											/>
											<span className="min-w-0 flex-1">
												<span className="flex flex-wrap items-center gap-1.5 text-ui font-medium text-ink">
													<span>{finding.title}</span>
													{finding.recommended && (
														<span className="rounded-xs bg-green-soft px-1.5 py-px font-sans text-meta font-medium text-green">
															Recommended
														</span>
													)}
													{finding.kind && (
														<span className="rounded-xs bg-code px-1.5 py-px font-mono text-meta text-muted">{finding.kind}</span>
													)}
													{finding.effort && (
														<span className="rounded-xs bg-code px-1.5 py-px font-mono text-meta text-muted">effort: {finding.effort}</span>
													)}
													{finding.risk && (
														<span
															className={cn(
																"rounded-xs px-1.5 py-px font-mono text-meta",
																finding.risk === "high" ? "bg-red-soft text-red" : "bg-code text-muted",
															)}
														>
															risk: {finding.risk}
														</span>
													)}
												</span>
												<p className="mt-0.5 text-talk text-muted">{finding.summary}</p>
												{finding.evidence && <p className="mt-0.5 font-mono text-meta text-subtle">{finding.evidence}</p>}
											</span>
										</label>
									</li>
								);
							})}
						</ul>
						{renderNoteInput("Optional instructions for selected findings…", "Findings picker note", "data-findings-note")}
						{renderActions([
							{
								label: `Apply Selected (${selectedFindings.length})`,
								dataAttr: "data-findings-submit",
								response: { selected: selectedFindings, ...notePayload },
								variant: "primary",
							},
						])}
					</div>
				);

			case "herder_review":
				return (
					<div className="space-y-2.5" data-card-herder-review="">
						{(req.payload.markdown || req.payload.body || req.payload.summary) && (
							<div className="max-h-72 overflow-y-auto rounded-xs border border-line bg-page p-3 text-ui">
								<Markdown text={req.payload.markdown ?? req.payload.body ?? req.payload.summary ?? ""} />
							</div>
						)}
						{req.payload.footerNote && <p className="text-meta text-subtle">{req.payload.footerNote}</p>}
						{req.payload.allowNote !== false &&
							renderNoteInput("Optional feedback or revision note…", "Herder review note", "data-herder-review-note")}
						{renderActions([
							{ label: "Approve", dataAttr: "data-herder-approve", response: { choice: "approve", ...notePayload }, variant: "primary" },
							{ label: "Reject", dataAttr: "data-herder-reject", response: { choice: "reject", ...notePayload }, danger: true },
						])}
					</div>
				);

			case "confirm":
				return (
					<>
						{req.message && <p className="whitespace-pre-wrap text-talk text-muted">{req.message}</p>}
						{renderActions(
							[
								{ label: "Approve", dataAttr: "data-approval-approve", response: { confirmed: true }, variant: "primary" },
								{ label: "Deny", dataAttr: "data-approval-deny", response: { confirmed: false } },
							],
							req.message ? "mt-2.5 flex flex-wrap gap-2" : "flex flex-wrap gap-2",
						)}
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
						<Input
							type="text"
							value={inputValue}
							placeholder={req.placeholder ?? "Enter response…"}
							disabled={busy}
							onChange={handleValueChange}
							className="min-w-0 flex-1"
							data-approval-input=""
						/>
						{renderButton({ label: "Submit", dataAttr: "data-approval-submit", variant: "primary", type: "submit" })}
						{renderButton({ label: "Cancel", dataAttr: "data-approval-cancel", response: { cancelled: true }, variant: "quiet" })}
					</form>
				);

			case "editor":
				return (
					<form className="space-y-2" onSubmit={handleValueSubmit}>
						<Textarea
							mono
							value={inputValue}
							disabled={busy}
							rows={4}
							onChange={handleValueChange}
							className="min-h-0"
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

	if (lostAgentQuestion) {
		return (
			<div
				className="rounded-sm border border-line-strong bg-page px-3.5 py-3"
				data-agent-approval={requestId}
				data-request-id={requestId}
				data-agent-id={agentId}
				data-agent-lost-question={lostAgentQuestion.item.itemId}
				{...(entryId ? { "data-entry-id": entryId } : {})}
			>
				<AttentionQuestion
					item={lostAgentQuestion.item}
					from="agent"
					lost
					onForget={effectiveForgetAttention}
				/>
			</div>
		);
	}

	return (
		<div
			className={cn(
				"relative overflow-hidden transition-[background-color,border-color,border-radius] duration-(--dur-panel) ease-(--ease-out-quint) motion-reduce:transition-none",
				isResolved
					? "rounded-xs border border-line bg-soft"
					: isSafetyApproval
						? "rounded-sm border border-yellow-glyph/50 bg-page"
						: "rounded-sm border border-line-strong bg-page",
				!isResolved && rollbackNudge && displayError && "pika-rollback-nudge",
			)}
			data-agent-approval={requestId}
			data-request-id={requestId}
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
				className={cn(
					"grid transition-[grid-template-rows,opacity] ease-(--ease-out-quint) motion-reduce:transition-none",
					isResolved
						? "pointer-events-none grid-rows-[0fr] opacity-0 duration-(--dur-panel)"
						: "grid-rows-[1fr] opacity-100 duration-[200ms]",
				)}
				aria-hidden={isResolved || undefined}
				data-approval-body-collapse={isResolved ? "collapsed" : "expanded"}
			>
				<div className="overflow-hidden">
					{effectiveRequest &&
						(effectiveRequest.method === "ask_user" ? (
							<AskUserCard
								agentId={agentId}
								requestId={requestId}
								title={effectiveRequest.title}
								payload={effectiveRequest.payload}
								busy={busy}
								error={displayError}
								agentQuestionStatus={agentQuestionStatus}
								onSubmit={(response) => void submit(response)}
								onDismiss={() => void submit({ cancelled: true })}
							/>
						) : (
							<div className="flex flex-col">
								<div className="flex min-h-7 items-center justify-between gap-2 border-b border-line bg-sidebar/70 px-3.5 py-1.5">
									<div className="flex min-w-0 flex-1 items-center gap-2">
										<span className="size-1.5 shrink-0 rounded-full bg-yellow-glyph" aria-hidden="true" />
										<h3
											className="min-w-0 flex-1 truncate text-ui font-semibold text-ink"
											title={effectiveRequest.title || "Agent request"}
										>
											{effectiveRequest.title || "Agent request"}
										</h3>
										{effectiveRequest.method !== "diff_review" && (
											<span
												className={cn(
													"shrink-0 rounded-xs px-1.5 py-px font-sans text-meta font-medium",
													isSafetyApproval ? "bg-yellow/15 text-yellow" : "bg-code text-muted",
												)}
											>
												{approvalHeaderLabel(effectiveRequest)}
											</span>
										)}
									</div>
									{effectiveRequest.method === "diff_review" && (
										<IconButton
											type="button"
											size="icon-xs"
											label="Cancel request"
											title="Cancel request"
											disabled={busy}
											onClick={() => void submit({ cancelled: true })}
											data-approval-cancel=""
											className={cn("shrink-0 text-subtle hover:text-ink", APPROVAL_BTN_PRESS)}
										>
											<X {...uiIcon(14)} />
										</IconButton>
									)}
								</div>
								{effectiveRequest.method === "diff_review" ? (
									renderBody(effectiveRequest)
								) : (
									<div className="bg-page px-3.5 py-3">
										{renderBody(effectiveRequest)}
										{displayError && (
											<div
												role="alert"
												className="mt-2.5 rounded-xs border border-red/30 bg-red-soft px-2.5 py-1.5 text-meta text-red"
												data-approval-error=""
											>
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
			className={cn(
				"flex items-center gap-0.5 opacity-0 transition-opacity duration-(--dur-micro) ease-(--ease-standard) group-hover/entry:opacity-100 focus-within:opacity-100 motion-reduce:transition-none",
				className,
			)}
		>
			{copyTextValue && (
				<IconButton
					type="button"
					label={copied ? "Copied response" : "Copy response"}
					tooltip={copied ? "Copied" : "Copy response"}
					size="icon-xs"
					onClick={() => void copy(copyTextValue)}
					className={cn("rounded-xs", copied ? "text-green" : "text-muted hover:text-ink")}
					data-entry-copy={entryId}
				>
					<Icon name={copied ? "check" : "copy"} {...uiIcon(14)} />
				</IconButton>
			)}
			<IconButton
				type="button"
				size="icon-xs"
				disabled={!connected}
				onClick={() => onFork(entryId)}
				label="Fork from checkpoint"
				tooltip="Fork from checkpoint"
				className="rounded-xs"
				data-entry-fork={entryId}
			>
				<GitFork {...uiIcon(14)} />
			</IconButton>
			<IconButton
				type="button"
				size="icon-xs"
				disabled={!connected}
				onClick={() => onNavigateTree(entryId)}
				label="Navigate branch tree"
				tooltip="Navigate branch tree"
				className="rounded-xs"
				data-entry-navigate={entryId}
			>
				<GitBranch {...uiIcon(14)} />
			</IconButton>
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
	surfaceId,
	entryId,
	text,
	images,
	streaming,
	surface = "agent",
	connected,
	compact = false,
	runSummary,
	onFork,
	onNavigateTree,
}: AssistantMessageSurfaceProps) {
	return (
		<div
			className={cn("group/entry space-y-1.5 font-reading text-ink", compact ? "relative text-talk" : "text-read")}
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
						return check.kind === "allowed" ? (
							<img
								key={`${entryId ?? surfaceId}-img-${index}`}
								src={check.src}
								alt=""
								className="max-h-72 rounded-sm border border-line object-contain"
							/>
						) : null;
					})}
				</div>
			)}
			{!streaming && runSummary?.receipt?.hasDeliverables && (
				<div className="pt-1">
					<RunReceiptBar receipt={runSummary.receipt} compact={compact} />
				</div>
			)}
			{compact ? (
				<div className={cn(DOCKED_ACTIONS, streaming && "hidden")} data-assistant-footer-slot={streaming ? "streaming" : "settled"}>
					{!streaming && entryId && onFork && onNavigateTree && (
						<EntryActionBar
							entryId={entryId}
							copyTextValue={text || undefined}
							connected={connected}
							onFork={onFork}
							onNavigateTree={onNavigateTree}
						/>
					)}
				</div>
			) : (
				<div
					className="relative mt-1 flex h-[16px] items-center justify-between gap-2"
					data-assistant-footer-slot={streaming ? "streaming" : "settled"}
				>
					<span
						aria-hidden={!streaming}
						className={cn(
							"inline-flex h-[16px] items-center gap-1.5 text-meta leading-none text-subtle transition-opacity duration-(--dur-micro) ease-(--ease-standard) motion-reduce:transition-none",
							streaming ? "opacity-100" : "pointer-events-none opacity-0",
						)}
					>
						{streaming && (
							<>
								<StatusGlyph mark="working" size={14} />
								<span>Streaming…</span>
							</>
						)}
					</span>
					{!streaming && entryId && onFork && onNavigateTree && (
						<div className="absolute inset-0 flex items-center justify-end gap-2">
							<EntryActionBar
								entryId={entryId}
								copyTextValue={text || undefined}
								connected={connected}
								onFork={onFork}
								onNavigateTree={onNavigateTree}
								className="h-[16px]"
							/>
						</div>
					)}
				</div>
			)}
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
	surfaceId: string;
	entryId?: string;
	runIndex?: number;
	text: string;
	imageCount: number;
	images?: readonly UserPromptImage[];
	needsLoad?: boolean;
	onReadEntry?: (entryId: string, opts?: { silent?: boolean }) => void;
	optimistic: boolean;
	surface?: "agent" | "conversation";
	connected: boolean;
	compact?: boolean;
	/** When it was sent; only the docked look shows it. */
	at?: number;
	onFork?: (entryId: string) => void;
	onNavigateTree?: (targetId: string) => void;
}

export const UserPromptBubble = memo(function UserPromptBubble({
	surfaceId,
	entryId,
	runIndex,
	text,
	imageCount,
	images,
	needsLoad = false,
	onReadEntry,
	optimistic,
	surface = "agent",
	connected,
	compact = false,
	at,
	onFork,
	onNavigateTree,
}: UserPromptBubbleProps) {
	const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(() => new Set());
	const requestedEntryIdRef = useRef<string | null>(null);
	useEffect(() => {
		if (!needsLoad || !connected || !entryId || !onReadEntry) return;
		if (requestedEntryIdRef.current === entryId) return;
		requestedEntryIdRef.current = entryId;
		onReadEntry(entryId, { silent: true });
	}, [connected, entryId, needsLoad, onReadEntry]);

	const parsed = parseSurfaceContextPrefix(text);
	const displayText = parsed.text;
	const hasRichImages = Boolean(images && images.length > 0);
	const showLegacyImageCount = !hasRichImages && imageCount > 0;
	const actions = !optimistic && entryId && onFork && onNavigateTree && (
		<EntryActionBar
			entryId={entryId}
			copyTextValue={displayText || text || undefined}
			connected={connected}
			onFork={onFork}
			onNavigateTree={onNavigateTree}
		/>
	);
	const mediaNodes = hasRichImages && images && (
		<div
			className={cn("flex flex-wrap items-start gap-2", compact ? "mt-1.5" : (displayText || parsed.chips.length > 0) && "mt-2")}
			data-user-images=""
		>
			{images.map((img) => {
				const check =
					img.data && !failedImages.has(img.key)
						? classifyImageContent({ data: img.data, ...(img.mimeType ? { mimeType: img.mimeType } : {}) })
						: undefined;
				if (check?.kind === "allowed") {
					return (
						<img
							key={img.key}
							src={check.src}
							alt={img.name}
							loading="lazy"
							data-user-image-preview=""
							onError={() =>
								setFailedImages((prev) => {
									if (prev.has(img.key)) return prev;
									const next = new Set(prev);
									next.add(img.key);
									return next;
								})
							}
							className={cn(
								"block rounded-xs border border-line bg-page object-contain",
								compact ? "max-h-20 max-w-[160px]" : "max-h-28 max-w-[200px]",
							)}
						/>
					);
				}
				return (
					<div
						key={img.key}
						data-user-image-fallback=""
						className="inline-flex max-w-full items-center gap-1.5 rounded-xs border border-line bg-page px-2 py-1 text-meta text-muted"
					>
						<ImageIcon {...uiIcon(14)} className="shrink-0 text-subtle" aria-hidden="true" />
						<span className="min-w-0 truncate text-ink">{img.name}</span>
						{img.byteLength !== undefined && (
							<>
								<span className="shrink-0 text-subtle" aria-hidden="true">
									·
								</span>
								<span className="shrink-0 tnum text-subtle">{formatBytes(img.byteLength)}</span>
							</>
						)}
					</div>
				);
			})}
		</div>
	);

	const surfaceAttrs = {
		"data-user-surface": surfaceId,
		"data-agent-user-prompt": "",
		...(runIndex !== undefined ? { "data-run-directive": String(runIndex) } : {}),
		...(optimistic
			? surface === "conversation"
				? { "data-conversation-optimistic-prompt": surfaceId }
				: { "data-agent-optimistic-prompt": surfaceId }
			: entryId
				? { "data-entry-id": entryId }
				: {}),
	};

	if (compact) {
		return (
			<div className={cn("group/entry relative first:mt-0 mt-4", optimistic && "pika-bubble-morph")} {...surfaceAttrs}>
				<div className="relative rounded-md bg-soft px-2.5 py-2">
					<span className="sr-only">You{at !== undefined ? `, ${formatDateTime(at)}` : ""}</span>
					{actions && <div className={DOCKED_ACTIONS}>{actions}</div>}
					<MessageContextChips chips={parsed.chips} className="mt-1.5" />
					{displayText && <p className="mt-1 font-reading text-talk break-words whitespace-pre-wrap text-ink">{displayText}</p>}
					{mediaNodes}
					{showLegacyImageCount && <p className="mt-1 text-meta text-subtle">{imageCount} attached image(s)</p>}
				</div>
			</div>
		);
	}

	return (
		<QuestionSlip
			text={displayText}
			chips={parsed.chips.length > 0 ? <MessageContextChips chips={parsed.chips} /> : undefined}
			media={mediaNodes}
			legacyImageCount={showLegacyImageCount ? imageCount : undefined}
			actions={actions}
			optimistic={optimistic}
			srLabel={`You${at !== undefined ? `, ${formatDateTime(at)}` : ""}`}
			attrs={surfaceAttrs}
		/>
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
	onReadEntry?: (entryId: string, opts?: { silent?: boolean }) => void;
	onFork: (entryId: string) => void;
	onNavigateTree: (targetId: string) => void;
}) {
	const showLoadingEntry = useDelayedPending(loadingEntry);
	const userEntry = parseUserEntryMedia(entry, loadedContent);
	if (userEntry) {
		return (
			<UserPromptBubble
				surfaceId={userEntry.id}
				entryId={userEntry.id}
				text={userEntry.text}
				images={userEntry.images}
				imageCount={userEntry.images.length}
				needsLoad={userEntry.needsLoad}
				{...(onReadEntry ? { onReadEntry } : {})}
				optimistic={false}
				connected={connected}
				compact={compact}
				{...(userEntry.timestamp !== undefined ? { at: userEntry.timestamp } : {})}
				onFork={onFork}
				onNavigateTree={onNavigateTree}
			/>
		);
	}

	if (isOversizedStub(entry)) {
		return (
			<div className="rounded-sm border border-line bg-sidebar/60 p-3 text-ui" data-oversized-entry={entry.id}>
				<div className="flex flex-wrap items-center gap-2">
					<span className="font-medium text-ink">Oversized entry</span>
					<span className="font-mono text-meta text-subtle">{entry.type}</span>
					<span className="tnum text-meta text-muted">{formatBytes(entry.byteLength)}</span>
					{!loadedContent && onReadEntry && (
						<Button
							type="button"
							variant="secondary"
							size="xs"
							disabled={!connected || loadingEntry}
							onClick={() => onReadEntry(entry.id)}
							className="ml-auto"
							data-load-oversized={entry.id}
						>
							{showLoadingEntry && <WorkingRing size={14} />}
							<span>{showLoadingEntry ? "Streaming chunks…" : "Load full entry"}</span>
						</Button>
					)}
				</div>
				{loadedContent ? (
					<pre
						className="mt-2 max-h-96 overflow-auto rounded-xs border border-line bg-page p-2 font-mono text-meta whitespace-pre-wrap"
						data-oversized-loaded={entry.id}
					>
						{loadedContent}
					</pre>
				) : (
					<pre className="mt-2 overflow-x-auto font-mono text-meta whitespace-pre-wrap text-muted">{sanitize(entry.preview)}</pre>
				)}
			</div>
		);
	}

	const rec = entry as SessionEntryRecord;
	if (rec.type === "compaction") {
		return (
			<div className="flex items-center gap-3 py-1 text-meta text-subtle" data-entry-compaction={rec.id}>
				<span className="h-px flex-1 bg-line" aria-hidden="true" />
				<span>Context compacted</span>
				<span className="h-px flex-1 bg-line" aria-hidden="true" />
			</div>
		);
	}
	return null;
});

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
	if (item.kind === "worklog") return (compact ? 28 + 24 * Math.min(item.toolCount ?? 1, 4) : 34) + (item.collaboration?.length ?? 0) * 76;
	if (item.kind === "collaboration") {
		const lines = Math.min(3, Math.max(1, Math.ceil(item.event.text.length / 72)));
		return 30 + lines * 20 + (item.event.text.length > 220 || item.event.text.split("\n").length > 3 ? 20 : 0);
	}
	if (item.kind === "approval_resolution") return 76;
	if (item.kind === "assistant") {
		const lines = Math.min(20, Math.max(2, Math.ceil(item.text.length / 78)));
		return Math.round(lines * (compact ? 22 : 26) + 32);
	}
	return compact ? 72 : 64;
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
	/** Named over its turns in the docked look. */
	agentName?: string;
	attaching?: boolean;
	emptyMessage: string;
	pendingWakingLabel: string;
	pendingThinkingLabel: string;
	onReadEntry?: (entryId: string, opts?: { silent?: boolean }) => void;
	onFork: (entryId: string) => void;
	onNavigateTree: (targetId: string) => void;
	onStreamMutate?: () => void;
	pendingRequests?: readonly PendingAgentUIRequest[];
	resolvedApprovals?: readonly ResolvedApprovalRecord[];
	spawnPhase?: SpawnPhase;
	lastRollback?: AgentMutationMeta["lastRollback"];
	onRespond?: (requestId: string, response: AgentUIResponse) => Promise<void>;
	onSelectChatroom?: (room: string) => void;
	onSelectPeer?: (peer: CollaborationPeer) => void;
	botControlled?: boolean;
	attentionItems?: readonly AttentionItem[];
	lostAttention?: readonly LostAttentionItem[];
	onForgetAttention?: (itemId: string) => void;
}

const spawnStatusLabel = (phase: SpawnPhase, surface: "agent" | "conversation") =>
	phase === "creating_worktree"
		? "Creating worktree…"
		: phase === "spawning"
			? surface === "conversation"
				? "Starting conversation…"
				: "Starting agent…"
			: phase === "queued"
				? "Queued (worker pool busy)…"
				: "Hydrating session…";

interface ApprovalRenderItem {
	requestId: string;
	request?: PendingAgentUIRequest;
	resolved?: ResolvedApprovalRecord;
	anchorEntryId: string | null;
}

interface RunTimelineMeta {
	userRunIndex: ReadonlyMap<number, number>;
	assistantSummary: ReadonlyMap<number, AssistantRunSummary>;
	worklogTrailingReceipt: ReadonlyMap<number, RunReceipt>;
	totalRuns: number;
	/** Where the turns of the agent begin, with the time of the last thing in each. */
	agentTurns: ReadonlyMap<number, number | undefined>;
	/** The turn of the agent that nobody answered yet. */
	openTurn?: number;
}

const approvalResolutionToRecord = (item: ApprovalResolutionItem): ResolvedApprovalRecord => ({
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

const timeOfItem = (item: WorklogBlock | AssistantProseItem): number | undefined =>
	item.kind === "assistant"
		? parseEpochMs(item.entry.timestamp)
		: item.steps.reduce<number | undefined>((last, step) => step.finishedAt ?? step.startedAt ?? last, undefined);

/** One agent's part of the docked look, headless: plain prose and tools on the page ground; the speaker stays screen-reader-only. */
function dockedNodes(
	key: string,
	nodes: readonly ReactNode[],
	head: { name: string; at?: number; working: boolean } | undefined,
): ReactNode[] {
	return [
		...(head
			? [
					<span key={`sr:${key}`} className="sr-only">
						{head.name}
						{head.working ? ", Working" : head.at !== undefined ? `, ${formatDateTime(head.at)}` : ""}
					</span>,
				]
			: []),
		<div key={key} className={cn("flex min-w-0 flex-col gap-2", head && "mt-1", DOCKED_BODY)} data-docked-turn="">
			{nodes}
		</div>,
	];
}

function renderApprovalCard(
	agentId: string,
	item: ApprovalRenderItem,
	lastRollback: AgentMutationMeta["lastRollback"],
	onRespond?: (requestId: string, response: AgentUIResponse) => Promise<void>,
	opts?: {
		nodeId?: string;
		botControlled?: boolean;
		connected?: boolean;
		attentionItems?: readonly AttentionItem[];
		lostAttention?: readonly LostAttentionItem[];
		onForgetAttention?: (itemId: string) => void;
	},
): ReactNode {
	const rollbackMsg = lastRollback?.lane === `agent:${agentId}:respond:${item.requestId}` ? lastRollback.message : undefined;
	return (
		<ApprovalCard
			key={`${agentId}:${item.requestId}`}
			{...(opts?.nodeId ? { nodeId: opts.nodeId } : {})}
			agentId={agentId}
			{...(item.request ? { request: item.request } : {})}
			{...(item.resolved ? { resolved: item.resolved } : {})}
			{...(rollbackMsg ? { rollbackError: rollbackMsg } : {})}
			{...(opts?.botControlled !== undefined ? { botControlled: opts.botControlled } : {})}
			{...(opts?.connected !== undefined ? { connected: opts.connected } : {})}
			{...(opts?.attentionItems !== undefined ? { attentionItems: opts.attentionItems } : {})}
			{...(opts?.lostAttention !== undefined ? { lostAttention: opts.lostAttention } : {})}
			{...(opts?.onForgetAttention ? { onForgetAttention: opts.onForgetAttention } : {})}
			{...(onRespond ? { onRespond } : {})}
		/>
	);
}

interface SharedTranscriptRenderParams {
	nodeId?: string;
	agentId: string;
	cwd?: string;
	surface: "agent" | "conversation";
	connected: boolean;
	botControlled?: boolean;
	attentionItems?: readonly AttentionItem[];
	lostAttention?: readonly LostAttentionItem[];
	onForgetAttention?: (itemId: string) => void;
	compact: boolean;
	agentName: string;
	/** The last turn of the agent is still going on. */
	running: boolean;
	onSelectChatroom?: (room: string) => void;
	onSelectPeer?: (peer: CollaborationPeer) => void;
	loadedEntries?: Readonly<Record<string, string>>;
	loadingEntries: ReadonlySet<string>;
	runTimelineMeta: RunTimelineMeta;
	anchoredApprovals: ReadonlyMap<number, ApprovalRenderItem[]>;
	expandedWorklogKeys: ReadonlySet<string>;
	expandedLiveThinkingKeys: ReadonlySet<string>;
	onToggleWorklogExpanded: (encodedKeys: string, next: boolean) => void;
	onReadEntry?: (entryId: string, opts?: { silent?: boolean }) => void;
	onFork: (entryId: string) => void;
	onNavigateTree: (targetId: string) => void;
	lastRollback?: AgentMutationMeta["lastRollback"];
	onRespond?: (requestId: string, response: AgentUIResponse) => Promise<void>;
}

/** The name over an agent's turn, where one begins. */
function turnHeadAt(
	index: number,
	p: Pick<SharedTranscriptRenderParams, "agentName" | "running" | "runTimelineMeta">,
): { name: string; at?: number; working: boolean } | undefined {
	const { agentTurns } = p.runTimelineMeta;
	if (!agentTurns.has(index)) return undefined;
	const at = agentTurns.get(index);
	return { name: p.agentName, working: p.running && index === p.runTimelineMeta.openTurn, ...(at !== undefined ? { at } : {}) };
}

function renderHistoricalItemNodes(item: TranscriptGroupItem, index: number, p: SharedTranscriptRenderParams): ReactNode[] {
	const out: ReactNode[] = [];
	const Worklog = p.compact ? DockedWorklog : WorklogGroupView;
	if (item.kind === "worklog") {
		out.push(
			<Worklog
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
			out.push(<RunReceiptBar key={`receipt:${item.id}`} receipt={trailingReceipt} compact={p.compact} />);
		}
		for (const event of item.collaboration ?? []) {
			out.push(
				<CollaborationStrip
					key={event.id}
					event={event}
					compact={p.compact}
					{...(p.onSelectChatroom ? { onSelectChatroom: p.onSelectChatroom } : {})}
					{...(p.onSelectPeer ? { onSelectPeer: p.onSelectPeer } : {})}
				/>,
			);
		}
	} else if (item.kind === "collaboration") {
		out.push(
			<CollaborationStrip
				key={item.id}
				event={item.event}
				compact={p.compact}
				{...(p.onSelectChatroom ? { onSelectChatroom: p.onSelectChatroom } : {})}
				{...(p.onSelectPeer ? { onSelectPeer: p.onSelectPeer } : {})}
			/>,
		);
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
		out.push(
			<ApprovalCard
				key={item.id}
				{...(p.nodeId ? { nodeId: p.nodeId } : {})}
				agentId={p.agentId}
				entryId={item.entryId}
				persisted
				resolved={approvalResolutionToRecord(item)}
				{...(p.botControlled !== undefined ? { botControlled: p.botControlled } : {})}
				{...(p.lostAttention !== undefined ? { lostAttention: p.lostAttention } : {})}
				{...(p.onForgetAttention ? { onForgetAttention: p.onForgetAttention } : {})}
			/>,
		);
	} else {
		const userEntry = parseUserEntryMedia(item.entry, p.loadedEntries?.[item.entry.id]);
		if (userEntry) {
			const runIndex = p.surface === "agent" ? p.runTimelineMeta.userRunIndex.get(index) : undefined;
			out.push(
				<UserPromptBubble
					key={item.entry.id}
					surfaceId={item.entry.id}
					entryId={userEntry.id}
					{...(runIndex !== undefined ? { runIndex } : {})}
					text={userEntry.text}
					images={userEntry.images}
					imageCount={userEntry.images.length}
					needsLoad={userEntry.needsLoad}
					{...(p.onReadEntry ? { onReadEntry: p.onReadEntry } : {})}
					optimistic={false}
					surface={p.surface}
					connected={p.connected}
					compact={p.compact}
					{...(userEntry.timestamp !== undefined ? { at: userEntry.timestamp } : {})}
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
	if (p.compact && (item.kind === "worklog" || item.kind === "assistant"))
		out.splice(0, out.length, ...dockedNodes(item.id, out.slice(), turnHeadAt(index, p)));
	for (const approval of p.anchoredApprovals.get(index) ?? []) {
		out.push(
			renderApprovalCard(p.agentId, approval, p.lastRollback, p.onRespond, {
				nodeId: p.nodeId,
				botControlled: p.botControlled,
				connected: p.connected,
				attentionItems: p.attentionItems,
				lostAttention: p.lostAttention,
				onForgetAttention: p.onForgetAttention,
			}),
		);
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
	const { scrollEl, grouped, count, compact } = props;
	const mode = useTranscriptViewportMode(scrollEl);
	const virtualized = mode === "virtualized";
	const gapPx = compact ? 8 : 14;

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
	if (!virtualized) {
		const fallbackNodes: ReactNode[] = [];
		for (let i = 0; i < count; i++) {
			fallbackNodes.push(...renderHistoricalItemNodes(grouped[i]!, i, props));
		}
		return <>{fallbackNodes}</>;
	}

	const virtualItems = virtualizer.getVirtualItems();
	return (
		<div className="relative w-full shrink-0" style={{ height: virtualizer.getTotalSize() }} data-transcript-virtualized="true">
			{virtualItems.map((vItem) => {
				const item = grouped[vItem.index]!;
				return (
					<div
						key={vItem.key}
						data-index={vItem.index}
						ref={virtualizer.measureElement}
						className={cn(
							"absolute top-0 left-0 flex w-full flex-col",
							compact ? "gap-2" : "gap-3.5",
							vItem.index > 0 && item.kind === "entry" && isUserAttachEntry(item.entry) && "pt-4",
						)}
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
	unmatchedLostQuestions: readonly LostAttentionItem[];
	resolvedApprovalsCount: number;
	spawnPhase?: SpawnPhase;
	onToggleLiveThinking: (turnKey: string, next: boolean) => void;
	onAliasWorklogKeys: (blockId: string, aliasKeys: readonly string[]) => void;
}

/** Subscribed exclusively to `useAgentStream` for the active tail slice + live streaming deltas & zero-flicker handoff. */
const LiveTailRegion = memo(function LiveTailRegion({
	streamSource,
	node,
	agentId,
	cwd,
	surface,
	grouped,
	tailStartIndex,
	hasVisibleEntries,
	visibleOptimisticPrompts,
	loadedEntries,
	loadingEntries,
	fallbackStreamingMessages,
	fallbackBashExecutions,
	running,
	connected,
	botControlled,
	attentionItems,
	lostAttention,
	onForgetAttention,
	compact,
	agentName,
	attaching,
	emptyMessage,
	pendingWakingLabel,
	pendingThinkingLabel,
	onReadEntry,
	onFork,
	onNavigateTree,
	onStreamMutate,
	runTimelineMeta,
	anchoredApprovals,
	trailingApprovals,
	unmatchedLostQuestions,
	resolvedApprovalsCount,
	spawnPhase,
	lastRollback,
	onRespond,
	onSelectChatroom,
	onSelectPeer,
	expandedWorklogKeys,
	expandedLiveThinkingKeys,
	onToggleWorklogExpanded,
	onToggleLiveThinking,
	onAliasWorklogKeys,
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

	const isEmpty =
		!hasVisibleEntries &&
		visibleOptimisticPrompts.length === 0 &&
		liveStreamingMessages.length === 0 &&
		liveBashExecutions.length === 0 &&
		resolvedApprovalsCount === 0 &&
		spawnPhase === undefined;
	const showAttaching = useDelayedPending(attaching && isEmpty);
	const hasPendingWork =
		(visibleOptimisticPrompts.length > 0 || spawnPhase !== undefined) &&
		liveStreamingMessages.length === 0 &&
		liveBashExecutions.length === 0;
	const showSpawnStatus = useDelayedPending(hasPendingWork && spawnPhase !== undefined, { showDelayMs: 200, minHoldMs: 300 });
	const showPendingStatus = hasPendingWork && (spawnPhase !== undefined ? showSpawnStatus : true);
	const pendingStatusText = spawnPhase
		? spawnStatusLabel(spawnPhase, surface)
		: visibleOptimisticPrompts.some((p) => p.waking)
			? pendingWakingLabel
			: pendingThinkingLabel;

	const nodes: ReactNode[] = [];
	if (isEmpty) {
		if (attaching) {
			if (showAttaching) {
				nodes.push(
					<div key="__attaching__" className="flex items-center justify-center gap-2 py-8 text-meta text-subtle" data-agent-attaching="">
						<WorkingRing size={14} />
						<span>{surface === "conversation" ? "Loading conversation…" : "Loading agent…"}</span>
					</div>,
				);
			}
		} else {
			nodes.push(
				compact ? (
					<p key="__empty__" className="px-2.5 pt-6 text-meta text-subtle" data-agent-empty="">
						{emptyMessage}
					</p>
				) : (
					<p
						key="__empty__"
						className={cn("text-center text-talk text-subtle", surface === "conversation" ? "py-10" : "py-6")}
						{...(surface === "conversation" ? { "data-conversation-empty": "" } : { "data-agent-empty": "" })}
					>
						{emptyMessage}
					</p>
				),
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

	const Worklog = compact ? DockedWorklog : WorklogGroupView;
	/** Docked, what the agent does stands under its name; elsewhere it is as it was. */
	const pushAgent = (key: string, added: ReactNode[], head?: { name: string; at?: number; working: boolean }) => {
		if (added.length > 0) nodes.push(...(compact ? dockedNodes(key, added, head) : added));
	};
	for (let index = tailStartIndex; index < grouped.length; index++) {
		const item = grouped[index]!;
		const head = compact
			? turnHeadAt(index, { agentName, running: running && visibleOptimisticPrompts.length === 0, runTimelineMeta })
			: undefined;
		if (item.kind === "worklog") {
			const worklogKeys = collectWorklogKeys(item, handoffKeys);
			const isTrailing = index === lastGroupIndex;
			if (isTrailing && foldedMessageId && !worklogKeys.includes(foldedMessageId)) {
				worklogKeys.push(foldedMessageId);
			}
			const worklogIsLive = Boolean(running && isTrailing && !hasActiveActivityAfterTrailingWorklog);
			const added: ReactNode[] = [
				<Worklog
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
			];
			const trailingReceipt = runTimelineMeta.worklogTrailingReceipt.get(index);
			if (trailingReceipt && !worklogIsLive && !(isTrailing && liveStreamingMessages.length > 0)) {
				added.push(<RunReceiptBar key={`receipt:${item.id}`} receipt={trailingReceipt} compact={compact} />);
			}
			for (const event of item.collaboration ?? []) {
				added.push(
					<CollaborationStrip
						key={event.id}
						event={event}
						compact={compact}
						{...(onSelectChatroom ? { onSelectChatroom } : {})}
						{...(onSelectPeer ? { onSelectPeer } : {})}
					/>,
				);
			}
			pushAgent(item.id, added, head);
		} else if (item.kind === "collaboration") {
			nodes.push(
				<CollaborationStrip
					key={item.id}
					event={item.event}
					compact={compact}
					{...(onSelectChatroom ? { onSelectChatroom } : {})}
					{...(onSelectPeer ? { onSelectPeer } : {})}
				/>,
			);
		} else if (item.kind === "assistant") {
			const surfaceKey = handoffKeys.get(item.id) ?? item.id;
			const summary = surface === "agent" ? runTimelineMeta.assistantSummary.get(index) : undefined;
			pushAgent(
				surfaceKey,
				[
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
						{...(summary ? { runSummary: summary } : {})}
						onFork={onFork}
						onNavigateTree={onNavigateTree}
					/>,
				],
				head,
			);
		} else if (item.kind === "approval_resolution") {
			nodes.push(
				<ApprovalCard
					key={handoffKeys.get(item.entryId) ?? item.id}
					nodeId={node}
					agentId={agentId}
					entryId={item.entryId}
					persisted
					resolved={approvalResolutionToRecord(item)}
					{...(botControlled !== undefined ? { botControlled } : {})}
					{...(lostAttention !== undefined ? { lostAttention } : {})}
					{...(onForgetAttention ? { onForgetAttention } : {})}
				/>,
			);
		} else {
			const entryKey = handoffKeys.get(item.entry.id) ?? item.entry.id;
			const userEntry = parseUserEntryMedia(item.entry, loadedEntries?.[item.entry.id]);
			if (userEntry) {
				const runIndex = surface === "agent" ? runTimelineMeta.userRunIndex.get(index) : undefined;
				nodes.push(
					<UserPromptBubble
						key={entryKey}
						surfaceId={entryKey}
						entryId={userEntry.id}
						{...(runIndex !== undefined ? { runIndex } : {})}
						text={userEntry.text}
						images={userEntry.images}
						imageCount={userEntry.images.length}
						needsLoad={userEntry.needsLoad}
						{...(onReadEntry ? { onReadEntry } : {})}
						optimistic={false}
						surface={surface}
						connected={connected}
						compact={compact}
						{...(userEntry.timestamp !== undefined ? { at: userEntry.timestamp } : {})}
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
		for (const approval of anchoredApprovals.get(index) ?? []) {
			nodes.push(
				renderApprovalCard(agentId, approval, lastRollback, onRespond, {
					nodeId: node,
					botControlled,
					connected,
					attentionItems,
					lostAttention,
					onForgetAttention,
				}),
			);
		}
	}

	visibleOptimisticPrompts.forEach((prompt, idx) => {
		const runIndex = surface === "agent" ? runTimelineMeta.totalRuns + idx + 1 : undefined;
		nodes.push(
			<UserPromptBubble
				key={prompt.id}
				surfaceId={prompt.id}
				{...(runIndex !== undefined ? { runIndex } : {})}
				text={prompt.text}
				imageCount={prompt.imageCount}
				optimistic
				surface={surface}
				connected={connected}
				{...(botControlled !== undefined ? { botControlled } : {})}
				{...(attentionItems !== undefined ? { attentionItems } : {})}
				compact={compact}
			/>,
		);
	});
	// A turn that began after the last entry has its name here until its first entry is there.
	const liveNodes: ReactNode[] = [];
	const pushLive = (key: string, node: ReactNode) => {
		if (!compact) return void nodes.push(node);
		const first = liveNodes.length === 0 && (visibleOptimisticPrompts.length > 0 || runTimelineMeta.openTurn === undefined);
		const added = dockedNodes(key, [node], first ? { name: agentName, working: true } : undefined);
		liveNodes.push(...added);
		nodes.push(...added);
	};
	if (showPendingStatus) {
		pushLive(
			"__pending-status__",
			<div
				key="__pending-status__"
				className="row-in inline-flex items-center gap-2 py-1 text-meta text-subtle"
				{...(spawnPhase ? { "data-speculative-phase": spawnPhase } : {})}
				{...(surface === "conversation" ? { "data-conversation-pending-status": "" } : { "data-agent-pending-status": "" })}
			>
				<StatusGlyph mark="working" size={14} />
				<span>{pendingStatusText}</span>
			</div>,
		);
	}
	for (const msg of liveStreamingMessages) {
		const isFolded = msg.messageId === foldedMessageId;
		const pendingLabel = formatPendingToolsLabel(msg.pendingTools);
		if (msg.thinking && !isFolded) {
			const thinkingLive = !msg.text && !pendingLabel;
			pushLive(
				`thinking:${msg.messageId}`,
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
			pushLive(
				msg.messageId,
				<AssistantMessageSurface
					key={msg.messageId}
					surfaceId={msg.messageId}
					text={msg.text}
					streaming
					surface={surface}
					connected={connected}
					compact={compact}
				/>,
			);
		}
		if (pendingLabel && !(isFolded && foldedPendingTools)) {
			pushLive(
				`toolcall:${msg.messageId}`,
				compact ? (
					<DockedPending key={`toolcall:${msg.messageId}`} id={msg.messageId} label={pendingLabel} />
				) : (
					<div
						key={`toolcall:${msg.messageId}`}
						className="row-in inline-flex items-center gap-2 py-0.5 text-meta text-subtle"
						data-streaming-toolcall={msg.messageId}
					>
						<StatusGlyph mark="working" size={14} />
						<span>{pendingLabel}</span>
					</div>
				),
			);
		}
	}
	for (const bash of liveBashExecutions)
		pushLive(
			`bash:${bash.id}`,
			<StreamingBashBlock key={`bash:${bash.id}`} id={bash.id} command={bash.command} stdout={bash.stdout} stderr={bash.stderr} />,
		);
	for (const approval of trailingApprovals) {
		nodes.push(
			renderApprovalCard(agentId, approval, lastRollback, onRespond, {
				nodeId: node,
				botControlled,
				connected,
				attentionItems,
				lostAttention,
				onForgetAttention,
			}),
		);
	}
	for (const lostEntry of unmatchedLostQuestions) {
		nodes.push(
			<div
				key={`lost:${lostEntry.item.itemId}`}
				className="rounded-sm border border-line-strong bg-page px-3.5 py-3"
				data-agent-lost-question={lostEntry.item.itemId}
				data-request-id={lostEntry.item.agent?.requestId ?? ""}
				data-agent-id={agentId}
			>
				<AttentionQuestion item={lostEntry.item} from="agent" lost onForget={onForgetAttention} />
			</div>,
		);
	}

	return <>{nodes}</>;
});

export const AgentLiveStreamRegion = memo(function AgentLiveStreamRegion({
	streamSource,
	scrollEl = null,
	node,
	agentId,
	cwd,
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
	agentName = "Agent",
	attaching = false,
	emptyMessage,
	pendingWakingLabel,
	pendingThinkingLabel,
	onReadEntry,
	onFork,
	onNavigateTree,
	onStreamMutate,
	pendingRequests = EMPTY_PENDING_REQUESTS,
	resolvedApprovals = EMPTY_RESOLVED_APPROVALS,
	spawnPhase,
	lastRollback,
	onRespond,
	onSelectChatroom,
	onSelectPeer,
	botControlled,
	attentionItems,
	lostAttention,
	onForgetAttention,
}: AgentLiveStreamRegionProps) {
	const runtime = useOptionalWorkspaceRuntime();
	const effectiveLostAttention = lostAttention ?? runtime?.attention.lost;
	const effectiveForgetAttention = onForgetAttention ?? runtime?.attention.forget;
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

	const { anchoredApprovals, trailingApprovals, unmatchedLostQuestions } = useMemo(() => {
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
			} else if (item.kind === "collaboration") {
				indexById.set(item.event.entryId, i);
			} else {
				indexById.set(item.entry.id, i);
			}
		});

		const merged: ApprovalRenderItem[] = [];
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
			merged.push({ requestId: req.id, request: req, anchorEntryId: null });
		}

		const anchored = new Map<number, ApprovalRenderItem[]>();
		const trailing: ApprovalRenderItem[] = [];
		for (const item of merged) {
			const slot = item.anchorEntryId !== null ? indexById.get(item.anchorEntryId) : undefined;
			if (slot !== undefined) (anchored.get(slot) ?? (anchored.set(slot, []), anchored.get(slot)!)).push(item);
			else trailing.push(item);
		}
		const unmatchedLost =
			botControlled && effectiveLostAttention && effectiveLostAttention.length > 0
				? effectiveLostAttention.filter(
						(entry) =>
							entry.item.kind === "agent_question" &&
							entry.item.agent?.agentId === agentId &&
							(!entry.item.agent.requestId || !seenIds.has(entry.item.agent.requestId)),
					)
				: [];
		return { anchoredApprovals: anchored, trailingApprovals: trailing, unmatchedLostQuestions: unmatchedLost };
	}, [agentId, botControlled, effectiveLostAttention, grouped, pendingRequests, resolvedApprovals]);

	const runTimelineMeta = useMemo<RunTimelineMeta>(() => {
		const userRunIndex = new Map<number, number>();
		const assistantSummary = new Map<number, AssistantRunSummary>();
		const worklogTrailingReceipt = new Map<number, RunReceipt>();
		const agentTurns = new Map<number, number | undefined>();
		let openTurn: number | undefined;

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
			const isUser = item.kind === "entry" && isUserAttachEntry(item.entry);
			if (isUser) {
				finalizeRun();
				currentRunIdx += 1;
				userRunIndex.set(index, currentRunIdx);
				openTurn = undefined;
				runWorklogs = [];
				lastAssistantIdx = null;
				lastWorklogIdx = null;
				return;
			}
			if (item.kind === "worklog" || item.kind === "assistant") {
				openTurn ??= index;
				agentTurns.set(openTurn, timeOfItem(item) ?? agentTurns.get(openTurn));
			}
			if (item.kind === "worklog") {
				runWorklogs.push(item);
				lastWorklogIdx = index;
			} else if (item.kind === "assistant") {
				lastAssistantIdx = index;
			}
		});
		finalizeRun();

		return {
			userRunIndex,
			assistantSummary,
			worklogTrailingReceipt,
			totalRuns: currentRunIdx,
			agentTurns,
			...(openTurn !== undefined ? { openTurn } : {}),
		};
	}, [cwd, grouped]);

	const historicalCount = grouped.length > LIVE_TAIL_MAX_ITEMS ? grouped.length - LIVE_TAIL_MAX_ITEMS : 0;

	return (
		<>
			<HistoricalTranscriptList
				scrollEl={scrollEl}
				grouped={grouped}
				count={historicalCount}
				nodeId={node}
				agentId={agentId}
				{...(cwd ? { cwd } : {})}
				surface={surface}
				connected={connected}
				{...(botControlled !== undefined ? { botControlled } : {})}
				{...(attentionItems !== undefined ? { attentionItems } : {})}
				{...(effectiveLostAttention !== undefined ? { lostAttention: effectiveLostAttention } : {})}
				{...(effectiveForgetAttention ? { onForgetAttention: effectiveForgetAttention } : {})}
				compact={compact}
				agentName={agentName}
				running={running && visibleOptimisticPrompts.length === 0}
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
				{...(onSelectChatroom ? { onSelectChatroom } : {})}
				{...(onSelectPeer ? { onSelectPeer } : {})}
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
				{...(botControlled !== undefined ? { botControlled } : {})}
				{...(attentionItems !== undefined ? { attentionItems } : {})}
				{...(effectiveLostAttention !== undefined ? { lostAttention: effectiveLostAttention } : {})}
				{...(effectiveForgetAttention ? { onForgetAttention: effectiveForgetAttention } : {})}
				compact={compact}
				agentName={agentName}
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
				unmatchedLostQuestions={unmatchedLostQuestions}
				resolvedApprovalsCount={resolvedApprovals.length}
				{...(spawnPhase ? { spawnPhase } : {})}
				lastRollback={lastRollback}
				{...(onRespond ? { onRespond } : {})}
				{...(onSelectChatroom ? { onSelectChatroom } : {})}
				{...(onSelectPeer ? { onSelectPeer } : {})}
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
	/** Optional Bot assignment entries when no owner pill menu is mounted beside this button. */
	assignment?: AgentBotAssignmentProps;
}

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
	assignment,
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
				render={
					<IconButton
						type="button"
						label="Agent actions"
						tooltip="Agent actions"
						data-agent-overflow-menu=""
						className={triggerClassName}
					>
						<Ellipsis {...uiIcon(14)} />
					</IconButton>
				}
			/>
			<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[200px]" data-agent-overflow-content="">
				{assignment && (
					<>
						<AgentBotAssignmentItems {...assignment} />
						<DropdownMenuSeparator />
					</>
				)}
				{surfaceActions.length > 0 && (
					<>
						{surfaceActions.map((act) => (
							<DropdownMenuItem key={act.attr} disabled={!connected} onClick={act.run} {...{ [act.attr]: "" }}>
								{act.label}
							</DropdownMenuItem>
						))}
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
					onClick={() => void onCommand(agent.agentId, { type: "new_session", parentSession: agent.sessionId }).catch(reportError)}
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
					<DropdownMenuItem variant="destructive" onClick={() => onDelete(agent)} data-agent-delete="">
						Delete
					</DropdownMenuItem>
				)}
				{(agent.cwd || agent.pid !== undefined) && (
					<>
						<DropdownMenuSeparator />
						<div className="space-y-0.5 px-2 py-1 font-mono text-meta text-subtle select-text">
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

export type { OptimisticUserPrompt };

export function filterUnmatchedOptimisticPrompts(
	prompts: readonly OptimisticUserPrompt[],
	agentId: string | undefined,
	entries: readonly AgentAttachEntry[],
): OptimisticUserPrompt[] {
	return reconcileOptimisticPromptsWithEntries(prompts, agentId, entries).remaining;
}

export interface AgentThreadTranscriptBodyProps
	extends Pick<
		AgentThreadViewProps,
		| "node"
		| "nodeName"
		| "home"
		| "thread"
		| "connected"
		| "changedFileItems"
		| "changedFilesTruncated"
		| "worktreeDiffStat"
		| "onOpenCodeChanges"
		| "localNodeIdentity"
		| "nodeView"
		| "nodesClient"
		| "projectTerminals"
		| "onSelectTerminal"
		| "onNewProjectTerminal"
		| "onKillTerminal"
		| "onRestartTerminal"
		| "onSelectChangedFile"
		| "highlightsOpen"
		| "onCloseHighlights"
		| "onAttach"
		| "onDetach"
		| "onLoadMore"
		| "onReadEntry"
		| "onCommand"
		| "onRespond"
		| "onStop"
		| "onStopTask"
		| "onArchive"
		| "onDismissInterruption"
		| "onDelete"
		| "onOpenBrowser"
		| "onOpenShell"
		| "chatrooms"
		| "onSelectChatroom"
		| "telemetry"
		| "streamSource"
		| "mutationMeta"
		| "mountKey"
		| "surface"
		| "compact"
		| "hideHeader"
		| "attentionItems"
		| "lostAttention"
		| "onForgetAttention"
		| "bots"
		| "assignment"
		| "onSelectPeer"
	> {
	agent: AgentInfo;
	visibleOptimisticPrompts: readonly OptimisticUserPrompt[];
	scrollPinTrigger?: number;
	renderInspector?: boolean;
	onOpenBoard?: () => void;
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
	open: boolean;
	onClose: () => void;
	agent: AgentInfo;
	thread?: AgentThreadState;
	swarmActive: boolean;
	home?: string;
	projectTerminals?: readonly FloatingHighlightsTerminalItem[];
	onSelectTerminal?: (terminalId: string) => void;
	onNewProjectTerminal?: () => void;
	onKillTerminal?: (terminal: TerminalInfo) => void;
	onRestartTerminal?: (terminal: TerminalInfo) => void;
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	changedFilesTruncated?: boolean;
	worktreeDiffStat?: FloatingHighlightsDiffStat;
	onOpenCodeChanges?: () => void;
	onOpenBoard?: () => void;
	localNodeIdentity?: LocalDesktopNodeIdentity;
	nodeView?: NodeView;
	nodeId?: string;
	nodeName?: string;
	nodesClient?: NodesClient | null;
	onSelectChangedFile?: (path: string) => void;
	onSelectDescendant: (selection: OrchestrationSelection) => void;
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onOrchestrationCommand?: (command: AgentOrchestrationCommand) => Promise<void>;
	mutationMeta: AgentMutationMeta;
	highlightsHudProps: Partial<FloatingHighlightsCardProps>;
	connected: boolean;
	/** Explicit logical memory scope override (`"project:<id>"` or `null` for Unscoped; `undefined` uses `agent.projectKey`). */
	resolvedProjectKey?: string | null;
	resolvedProjectName?: string | null;
}) {
	const runtime = useOptionalWorkspaceRuntime();
	const hasExplicitScope = opts.resolvedProjectKey !== undefined;
	const memoryProjectKey = hasExplicitScope ? (opts.resolvedProjectKey ?? undefined) : opts.agent.projectKey;
	const memoryProjectName = hasExplicitScope
		? (opts.resolvedProjectName ?? undefined)
		: (opts.agent.projectName ?? (opts.agent.cwd ? opts.agent.cwd.split(/[\\/]/).filter(Boolean).at(-1) || opts.agent.cwd : undefined));
	return (
		<FloatingHighlightsCard
			open={opts.open}
			onClose={opts.onClose}
			orchestrationState={opts.thread?.orchestrationState}
			swarmActive={opts.swarmActive}
			{...(opts.projectTerminals ? { terminals: opts.projectTerminals } : {})}
			{...(opts.home ? { home: opts.home } : {})}
			{...(opts.onSelectTerminal ? { onSelectTerminal: opts.onSelectTerminal } : {})}
			{...(opts.onNewProjectTerminal ? { onNewTerminal: opts.onNewProjectTerminal } : {})}
			{...(opts.onKillTerminal ? { onKillTerminal: opts.onKillTerminal } : {})}
			{...(opts.onRestartTerminal ? { onRestartTerminal: opts.onRestartTerminal } : {})}
			processes={opts.thread?.processes}
			{...(opts.agent.sessionId ? { agentSessionId: opts.agent.sessionId } : {})}
			{...(opts.thread?.entries ? { entries: opts.thread.entries } : {})}
			{...(memoryProjectKey ? { projectKey: memoryProjectKey } : {})}
			{...(memoryProjectName ? { projectName: memoryProjectName } : {})}
			changedFiles={opts.changedFileItems}
			changedFilesTruncated={opts.changedFilesTruncated}
			worktreeDiffStat={opts.worktreeDiffStat}
			onOpenCodeChanges={opts.onOpenCodeChanges}
			onOpenBoard={opts.onOpenBoard}
			nodeId={opts.nodeId}
			agentId={opts.agent.agentId}
			nodeName={opts.nodeName}
			nodeView={opts.nodeView}
			localNodeIdentity={opts.localNodeIdentity}
			nodesClient={opts.nodesClient ?? runtime?.client ?? null}
			botControlled={isBotControlledAgent(opts.agent)}
			onSelectChangedFile={opts.onSelectChangedFile}
			onSelectDescendant={opts.onSelectDescendant}
			{...(opts.onStopTask ? { onStopTask: (target) => opts.onStopTask!(opts.agent.agentId, target) } : {})}
			{...(opts.onOrchestrationCommand ? { onOrchestrationCommand: opts.onOrchestrationCommand } : {})}
			mutationMeta={opts.mutationMeta}
			{...opts.highlightsHudProps}
			connected={opts.connected}
		/>
	);
});

export function AgentDescendantOverlay(opts: {
	selection: OrchestrationSelection | null;
	agentId: string;
	thread?: AgentThreadState;
	swarmActive?: boolean;
	connected: boolean;
	onClose: () => void;
	onStopTask?: (agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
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
	agent?: AgentInfo;
	thread?: AgentThreadState;
	ctrl: AgentThreadController;
	onPrewarm?: (agentId: string) => void;
	onOpenBoard?: () => void;
	compact: boolean;
}): Partial<ComposerDockProps> {
	const { agent, thread, ctrl, onPrewarm, onOpenBoard, compact } = opts;
	const isSpawning = isSpawningPhase(thread?.spawnPhase);
	return {
		sessionModes: agent?.sessionModes,
		onToggleSwarm: ctrl.handleToggleSwarm,
		...(ctrl.responseLanguage ? { responseLanguage: ctrl.responseLanguage } : {}),
		...(ctrl.languageState.base ? { sessionDefaultLanguage: ctrl.languageState.base } : {}),
		sessionLanguagePinned: ctrl.languageState.pinned,
		onChangeResponseLanguage: !isSpawning ? ctrl.handleSelectLanguage : undefined,
		orchestrationState: thread?.orchestrationState,
		onOpenBoard: compact ? undefined : onOpenBoard,
		contextUsage: agent?.contextUsage,
		onCompact: !isSpawning ? () => void ctrl.runCmd({ type: "compact" }) : undefined,
		compacting: ctrl.compacting,
		mutationMeta: ctrl.effectiveMutationMeta,
		onAbort: () => void ctrl.runCmd({ type: "abort" }),
		...(ctrl.agentId && onPrewarm ? { onPrewarm: () => onPrewarm(ctrl.agentId!) } : {}),
		canPrewarm: ctrl.canPrewarm,
		...(ctrl.agentId ? { prewarmScopeKey: ctrl.agentId } : {}),
	};
}

export const AgentThreadTranscriptBody = memo(function AgentThreadTranscriptBody({
	node,
	nodeName,
	home,
	agent,
	thread,
	connected,
	changedFileItems,
	changedFilesTruncated,
	worktreeDiffStat,
	onOpenCodeChanges,
	localNodeIdentity,
	nodeView,
	nodesClient,
	projectTerminals,
	onSelectTerminal,
	onNewProjectTerminal,
	onKillTerminal,
	onRestartTerminal,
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
	onDismissInterruption,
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
	surface = "agent",
	compact = false,
	hideHeader = false,
	renderInspector = true,
	onOpenBoard,
	onCommandError,
	bots,
	assignment,
	onSelectPeer,
	attentionItems,
	lostAttention,
	onForgetAttention,
}: AgentThreadTranscriptBodyProps) {
	const botNameOf = useMemo(() => createBotNameLookup(bots), [bots]);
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
		scrollRef,
		contentRef,
		threadKey: stableRegionKey,
		anchorThreadKey: `${stableRegionKey}:${liveThread?.sessionId ?? agent.sessionId ?? ""}`,
		firstEntryId: entries[0]?.id ?? null,
		entryCount: entries.length,
		itemCount: grouped.length + visibleOptimisticPrompts.length + pendingRequests.length + resolvedApprovals.length,
		enabled: true,
		scrollPinTrigger,
	});

	const caughtUp =
		liveThread?.hydrationState === "hydrated" && liveThread.sessionId === agent.sessionId && liveThread.leafId === agent.leafId;
	useShownThread(scrollRef, node, agentId);
	useReadAtEnd(node, agentId, agent.completedTurn, !isDetached && caughtUp, scrollEl);

	const { loadingMore, showLoadingMore, loadingEntries, handleLoadMore, handleReadEntryAction } = useTranscriptEntryLoaders({
		firstEntryId: entries[0]?.id,
		onLoadMore: onLoadMore ? (beforeId) => onLoadMore(agentId, beforeId) : undefined,
		onReadEntry: onReadEntry ? (entryId) => onReadEntry(agentId, entryId) : undefined,
		onError: onCommandError,
	});

	const runCmd = useCallback(
		async (command: AgentCommand) => {
			onCommandError?.(undefined);
			try {
				await onCommand(agentId, command);
			} catch (failure) {
				onCommandError?.(errorMessage(failure));
			}
		},
		[agentId, onCommand, onCommandError],
	);
	const handleForkEntry = useCallback((entryId: string) => void runCmd({ type: "fork", entryId }), [runCmd]);
	const handleNavigateTreeEntry = useCallback((targetId: string) => void runCmd({ type: "navigate_tree", targetId }), [runCmd]);
	const handleRespondApproval = useCallback(
		(requestId: string, response: AgentUIResponse) => onRespond(agentId, requestId, response),
		[agentId, onRespond],
	);

	const runState = liveThread?.runState ?? agent.runState;
	const running = isAgentRunningState(runState);
	const interrupted = !isSpawning && (runState === "interrupted" || Boolean(liveThread?.hostExit));
	const restart = runState === "interrupted" ? agent.interruptedByRestart : undefined;
	const attaching =
		connected &&
		!isSpawning &&
		runState !== "hibernated" &&
		liveThread?.spawnPhase === undefined &&
		(liveThread === undefined || liveThread.hydrationState === "loading");
	const effectiveMutationMeta = mutationMeta ?? EMPTY_AGENT_MUTATION_META;
	const compacting = Boolean(liveThread?.compacting || effectiveMutationMeta.compactingSince);
	const { highlightsHudProps } = useResolvedAgentHud({ agent, thread: liveThread, telemetry, chatrooms, onSelectChatroom });
	const effectiveHighlightsOpen = highlightsOpen ?? localHighlightsOpen;
	const handleCloseHighlights = onCloseHighlights ?? (() => setLocalHighlightsOpen(false));
	const previousHighlightsOpenRef = useRef(effectiveHighlightsOpen);
	useEffect(() => {
		if (previousHighlightsOpenRef.current === effectiveHighlightsOpen) return;
		previousHighlightsOpenRef.current = effectiveHighlightsOpen;
		setInspectedDescendant(null);
	}, [effectiveHighlightsOpen]);
	const swarmActive = liveThread?.orchestrationState
		? liveThread.orchestrationState.swarmActive
		: Boolean(agent.sessionModes?.some((m) => m.trim().toLowerCase() === "swarm"));
	const handleOrchestrationCommand = useCallback((command: AgentOrchestrationCommand) => onCommand(agentId, command), [agentId, onCommand]);
	const handleSteerWorker = useCallback(
		(workerId: string, message: string) => onCommand(agentId, { type: "orchestration", action: "worker_steer", workerId, message }),
		[agentId, onCommand],
	);
	const statusMeta = AGENT_STATUS_META[runState];

	const clearErrAnd =
		<A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
		async (...args: A) => {
			onCommandError?.(undefined);
			await fn(...args);
		};

	return (
		<>
			{!hideHeader && (
				<header className="flex h-11 shrink-0 items-center gap-2 border-b border-line bg-page px-4 text-ui">
					<div className="flex min-w-0 flex-1 items-center gap-2">
						<StatusGlyph mark={agentMark({ ...agent, runState })} size={14} />
						<span className="truncate font-semibold text-ink" data-agent-title="">
							{agentLabel(agent, home)}
						</span>
						<AgentOwnerMenu
							actor={deriveAgentActor(agent, botNameOf)}
							explicit
							className="shrink-0"
							{...(assignment ? { assignment } : {})}
						/>
						<span className={cn("shrink-0 text-meta font-medium", statusMeta.ink)}>{statusMeta.label}</span>
						<span className="min-w-0 truncate font-mono text-meta text-subtle" data-tip={agent.cwd}>
							{homePath(agent.cwd, home)}
						</span>
					</div>

					{!isSpawning && (
						<div className="ml-auto flex shrink-0 items-center gap-1">
							{onOpenBrowser && (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									disabled={!connected}
									onClick={() => onOpenBrowser(agent.agentId)}
									data-tip="Open BrowserTab for this agent"
									data-open-browser-tab=""
								>
									<Icon name="globe" {...uiIcon(14)} />
									Browser
								</Button>
							)}
							{onOpenShell && (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									disabled={!connected}
									onClick={onOpenShell}
									data-tip="Open auxiliary ShellTab"
									data-open-shell-tab=""
								>
									<Icon name="terminal" {...uiIcon(14)} />
									Shell
								</Button>
							)}
							<AgentOverflowMenu
								agent={agent}
								home={home}
								connected={connected}
								running={running}
								compacting={compacting}
								onCommand={clearErrAnd(onCommand)}
								onStop={clearErrAnd(onStop)}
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
					<div className="mx-auto w-full max-w-chat">
						<Callout
							tone="red"
							title={
								restart
									? "Interrupted by a restart"
									: isConversation
										? "Conversation worker exited unexpectedly"
										: "Agent worker exited unexpectedly (interrupted)"
							}
						>
							<div className={cn("flex flex-wrap items-center justify-between gap-2", "text-ui")}>
								{!isConversation || restart ? (
									<span>
										{restart ? (
											<>
												Stopped {formatDateTime(restart.at)}.
												{restart.doing ? ` Last step: ${restart.doing}${/[.?!…]$/.test(restart.doing) ? "" : "."}` : ""} A tool call that was
												open is not run again by itself.
											</>
										) : (
											<>
												{liveThread?.hostExit
													? `Worker exited${liveThread.hostExit.code !== null ? ` with code ${liveThread.hostExit.code}` : ""}${liveThread.hostExit.signal ? ` (${liveThread.hostExit.signal})` : ""}. `
													: ""}
												Pending tool calls were not auto-replayed to protect against duplicate side effects.
											</>
										)}
									</span>
								) : null}
								<span className="flex items-center gap-2">
									<Button
										type="button"
										variant="default"
										disabled={!connected}
										onClick={() => void runCmd({ type: "prompt", message: "Continue" })}
										{...(!isConversation ? { "data-agent-continue": "" } : {})}
									>
										Continue
									</Button>
									{restart && onDismissInterruption && (
										<Button
											type="button"
											variant="secondary"
											disabled={!connected}
											onClick={() => {
												onCommandError?.(undefined);
												onDismissInterruption(agentId).catch((failure: unknown) => onCommandError?.(errorMessage(failure)));
											}}
											data-agent-dismiss=""
										>
											Dismiss
										</Button>
									)}
								</span>
							</div>
						</Callout>
					</div>
				</div>
			)}

			<div className="relative flex min-h-0 flex-1">
				<div className="@container relative flex min-h-0 min-w-0 flex-1 flex-col">
					<div
						aria-hidden="true"
						data-stream-fade-top=""
						className="pointer-events-none absolute inset-x-0 top-0 z-[1] h-5 bg-gradient-to-b from-page to-transparent"
					/>
					<div
						ref={setScrollContainer}
						className={cn(
							"min-h-0 flex-1 overflow-y-auto select-text",
							"pb-10",
							!compact && "scroll-stable-both",
							isConversation
								? "px-5 pt-5"
								: compact
									? "px-2.5 pt-6"
									: cn(
											"pt-6 pl-5 duration-[180ms] ease-(--ease-standard) motion-reduce:transition-none sm:transition-[padding-right]",
											effectiveHighlightsOpen && !inspectedDescendant ? "inspector-safe-stream" : "pr-5",
										),
						)}
						{...(isConversation ? { "data-conversation-stream": "" } : { "data-agent-stream": "" })}
					>
						<div
							ref={contentRef}
							className={cn(
								"mx-auto flex w-full flex-col",
								isConversation ? "max-w-chat gap-3.5" : compact ? "gap-2 [&_.ws-working-ring]:text-blue-glyph" : "max-w-chat gap-3.5",
							)}
						>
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
								agentName={agentLabel(agent, home)}
								attaching={attaching}
								emptyMessage={
									runState === "hibernated"
										? isConversation
											? "This conversation is hibernated."
											: "This session is hibernated."
										: "No messages yet."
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
								botControlled={isBotControlledAgent(agent)}
								{...(attentionItems !== undefined ? { attentionItems } : {})}
								{...(lostAttention !== undefined ? { lostAttention } : {})}
								{...(onForgetAttention ? { onForgetAttention } : {})}
								{...(onSelectChatroom ? { onSelectChatroom } : {})}
								{...(onSelectPeer ? { onSelectPeer } : {})}
							/>

							{notices.map((n) => (
								<Callout key={n.id} tone={n.tone === "error" ? "red" : undefined} title={n.title}>
									{n.message}
								</Callout>
							))}
						</div>
					</div>
					<div
						aria-hidden="true"
						data-stream-fade-bottom=""
						className={cn("pointer-events-none absolute inset-x-0 z-[1] h-7 bg-gradient-to-t from-page to-transparent", "bottom-0")}
					/>
					<JumpToBottomChip
						visible={isDetached}
						hasUnread={hasUnread}
						onClick={() => scrollToBottom()}
						beside={!compact}
					/>
				</div>
				{renderInspector && !compact && !isConversation && !inspectedDescendant && (
					<AgentHighlightsCard
						open={effectiveHighlightsOpen}
						onClose={handleCloseHighlights}
						agent={agent}
						thread={liveThread}
						swarmActive={swarmActive}
						home={home}
						projectTerminals={projectTerminals}
						onSelectTerminal={onSelectTerminal}
						onNewProjectTerminal={onNewProjectTerminal}
						onKillTerminal={onKillTerminal}
						onRestartTerminal={onRestartTerminal}
						changedFileItems={changedFileItems}
						changedFilesTruncated={changedFilesTruncated}
						worktreeDiffStat={worktreeDiffStat}
						onOpenCodeChanges={onOpenCodeChanges}
						onOpenBoard={onOpenBoard}
						localNodeIdentity={localNodeIdentity}
						nodeView={nodeView}
						nodeId={node}
						nodeName={nodeName}
						nodesClient={nodesClient}
						onSelectChangedFile={onSelectChangedFile}
						onSelectDescendant={setInspectedDescendant}
						onStopTask={onStopTask}
						onOrchestrationCommand={handleOrchestrationCommand}
						mutationMeta={effectiveMutationMeta}
						highlightsHudProps={highlightsHudProps}
						connected={connected}
					/>
				)}
				{renderInspector && !isConversation && (
					<AgentDescendantOverlay
						selection={inspectedDescendant}
						agentId={agent.agentId}
						thread={liveThread}
						swarmActive={swarmActive}
						connected={connected}
						onClose={() => setInspectedDescendant(null)}
						onStopTask={onStopTask}
						onSteerWorker={handleSteerWorker}
						onOrchestrationCommand={handleOrchestrationCommand}
						mutationMeta={effectiveMutationMeta}
					/>
				)}
			</div>
		</>
	);
});

export function AgentThreadView(props: AgentThreadViewProps) {
	const {
		node,
		nodeName,
		home,
		agent,
		thread,
		connected,
		clientRole,
		providers = [],
		changedFileItems,
		changedFilesTruncated,
		worktreeDiffStat,
		onOpenCodeChanges,
		localNodeIdentity,
		nodeView,
		nodesClient,
		projectTerminals,
		onSelectTerminal,
		onNewProjectTerminal,
		onKillTerminal,
		onRestartTerminal,
		onSelectChangedFile,
		onConnectProvider,
		onReadContextDetails,
		onPrewarm,
		onStopTask,
		surfaceChips,
		onDismissSurfaceChip,
		onConsumeSurfaceChips,
		onSelectSurfaceChip,
		streamSource,
		surface = "agent",
		header,
		draft,
		toolsBar,
		composerDisabled,
		composerPlaceholder,
		composerError,
		onDismissComposerError,
		composerClassName,
		compact = false,
		hideHeader = false,
		mountKey,
		storeOwnedOptimistic = false,
	} = props;
	const isConversation = surface === "conversation";
	const isDraft = !agent;
	const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
	const composerRef = useRef<ComposerDockHandle>(null);
	const rootRef = useRef<HTMLDivElement>(null);
	const savedBoardScrollRef = useRef<number | null>(null);
	const openerFocusRef = useRef<HTMLElement | null>(null);
	const [boardOpen, setBoardOpen] = useState(false);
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
	const openBoard = useCallback(() => {
		if (boardOpen) return;
		if (savedBoardScrollRef.current === null) {
			const scrollEl = rootRef.current?.querySelector<HTMLElement>("[data-agent-stream]");
			savedBoardScrollRef.current = scrollEl ? scrollEl.scrollTop : 0;
		}
		const active = typeof document !== "undefined" ? document.activeElement : null;
		openerFocusRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
		ctrl.setInspectedDescendant(null);
		setBoardOpen(true);
	}, [boardOpen, ctrl.setInspectedDescendant]);
	const closeBoard = useCallback(() => setBoardOpen(false), []);
	useEffect(() => {
		savedBoardScrollRef.current = null;
		openerFocusRef.current = null;
		setBoardOpen(false);
	}, [agent?.agentId]);
	useLayoutEffect(() => {
		if (boardOpen) return;
		const saved = savedBoardScrollRef.current;
		const opener = openerFocusRef.current;
		if (saved === null && opener === null) return;
		savedBoardScrollRef.current = null;
		openerFocusRef.current = null;
		if (saved !== null) {
			const scrollEl = rootRef.current?.querySelector<HTMLElement>("[data-agent-stream]");
			if (scrollEl) scrollEl.scrollTop = saved;
		}
		const target = opener ?? rootRef.current?.querySelector<HTMLElement>("[data-board-chip]") ?? null;
		if (target?.isConnected) target.focus({ preventScroll: true });
	}, [boardOpen]);
	useEffect(() => {
		if (!boardOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			ctrl.setInspectedDescendant(null);
			setBoardOpen(false);
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [boardOpen, ctrl.setInspectedDescendant]);

	const runtime = useOptionalWorkspaceRuntime();
	const runtimeNodesClient = runtime?.client ?? null;
	const sandboxPillClient = nodesClient ?? runtimeNodesClient;
	const sandboxPill = useMemo(() => {
		if (isConversation || !agent || !sandboxPillClient || !isAgentSandboxState(agent.sandbox)) return undefined;
		const sandbox = agent.sandbox;
		const supported = sandboxPillClient.hasCapability(node, "sandbox");
		if (!supported) return undefined;
		const command = (payload: AgentCommand) => sandboxPillClient.commandAgent(node, agent.agentId, payload, { skipOptimistic: true });
		const loadStatus = async (): Promise<SandboxStatusData | null> => {
			const res = await command({ type: "sandbox_status" });
			const data = (res?.data ?? null) as SandboxStatusData | null;
			return data && isAgentSandboxState(data.status) ? data : null;
		};
		return (
			<SandboxStatusPill
				sandbox={sandbox}
				supported={supported}
				disabled={!connected}
				onSetEnabled={async (enabled) => {
					await command({ type: "set_sandbox", enabled });
				}}
				onAllow={async (path, scope) => {
					await command({ type: "sandbox_allow", path, scope });
				}}
				onDeny={async (path) => {
					await command({ type: "sandbox_deny", path });
				}}
				onRefreshProbe={async () => {
					await sandboxPillClient.nodeSandboxStatus(node, true);
				}}
				onLoadStatus={loadStatus}
			/>
		);
	}, [agent, connected, isConversation, node, sandboxPillClient]);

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
		return (
			<div className="flex flex-1 items-center justify-center p-8 text-ui text-subtle" data-agent-missing="">
				Agent session is not available on {nodeName}.
			</div>
		);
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
					...(nextServiceTier !== undefined && nextServiceTier !== (draft.serviceTier ?? "standard")
						? { serviceTier: nextServiceTier }
						: {}),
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
		? {
				"data-conversation-canvas": "",
				"data-conversation-id": agent?.agentId ?? "draft",
				...(node ? { "data-conversation-node-id": node } : {}),
			}
		: agent
			? { "data-agent-thread": agent.agentId, "data-agent-status": ctrl.runState, "aria-label": agentLabel(agent, home) }
			: {};
	const transcriptBody = agent ? (
		<AgentThreadTranscriptBody
			{...props}
			agent={agent}
			thread={liveThread}
			home={home}
			surface={surface}
			highlightsOpen={ctrl.effectiveHighlightsOpen && !boardOpen && !ctrl.inspectedDescendant}
			onCloseHighlights={ctrl.handleCloseHighlights}
			telemetry={ctrl.hud.resolvedTelemetry}
			mutationMeta={ctrl.effectiveMutationMeta}
			visibleOptimisticPrompts={ctrl.visibleOptimisticPrompts}
			scrollPinTrigger={ctrl.scrollPinTrigger}
			{...(mountKey ? { mountKey } : {})}
			compact={compact}
			hideHeader={hideHeader || Boolean(header)}
			renderInspector={false}
			onOpenBoard={openBoard}
			onCommandError={ctrl.setCommandError}
		/>
	) : null;

	return (
		<AgentStreamTargetProvider value={streamTarget}>
			<MarkdownFileResolverContext.Provider value={resolveMarkdownFile}>
				<div ref={rootRef} className="flex min-h-0 min-w-0 flex-1 bg-page text-ink" {...rootAttrs}>
					<div className="flex min-h-0 min-w-0 flex-1 flex-col">
						{header}
						<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
							{agent ? (
								<>
									{isConversation ? (
										transcriptBody
									) : (
										<div
											data-agent-transcript-surface=""
											data-board-hidden={boardOpen && !compact ? "" : undefined}
											className={cn(
												"flex min-h-0 min-w-0 flex-1 flex-col",
												boardOpen && !compact && "invisible pointer-events-none",
											)}
											aria-hidden={boardOpen && !compact ? true : undefined}
											inert={boardOpen && !compact ? true : undefined}
										>
											{transcriptBody}
										</div>
									)}
									{!compact && !isConversation && !ctrl.inspectedDescendant && (
										<AgentHighlightsCard
											open={ctrl.effectiveHighlightsOpen && !boardOpen}
											onClose={ctrl.handleCloseHighlights}
											agent={agent}
											thread={liveThread}
											swarmActive={ctrl.swarmActive}
															home={home}
											projectTerminals={projectTerminals}
											onSelectTerminal={onSelectTerminal}
											onNewProjectTerminal={onNewProjectTerminal}
											onKillTerminal={onKillTerminal}
											onRestartTerminal={onRestartTerminal}
											changedFileItems={changedFileItems}
											changedFilesTruncated={changedFilesTruncated}
											worktreeDiffStat={worktreeDiffStat}
											onOpenCodeChanges={onOpenCodeChanges}
											onOpenBoard={openBoard}
											localNodeIdentity={localNodeIdentity}
											nodeView={nodeView}
											nodeId={node}
											nodeName={nodeName}
											nodesClient={sandboxPillClient}
											onSelectChangedFile={onSelectChangedFile}
											onSelectDescendant={ctrl.setInspectedDescendant}
											onStopTask={onStopTask}
											onOrchestrationCommand={ctrl.handleOrchestrationCommand}
											mutationMeta={ctrl.effectiveMutationMeta}
											highlightsHudProps={ctrl.hud.highlightsHudProps}
											connected={connected}
										/>
									)}
									{boardOpen && !compact && !isConversation && (
										<div
											className="absolute inset-0 z-10 flex min-h-0 min-w-0 flex-col bg-page"
											data-agent-board-overlay=""
										>
											<AgentBoardView
												agent={agent}
												thread={liveThread}
												home={home}
												swarmActive={ctrl.swarmActive}
												connected={connected}
												onBack={closeBoard}
												onClearSettled={ctrl.handleClearSwarmSettled}
												onSelectDescendant={ctrl.setInspectedDescendant}
											/>
										</div>
									)}
								</>
							) : (
								<div
									className="min-h-0 flex-1 overflow-y-auto px-5 pt-6 pb-10 select-text"
									{...(isConversation ? { "data-conversation-stream": "" } : {})}
								>
									<div className="mx-auto flex w-full max-w-chat flex-col gap-3">{draft?.content}</div>
								</div>
							)}
						</div>

						<div
							className={cn("shrink-0 bg-page", compact ? "px-3 pt-2 pb-3" : "px-5 pt-1 pb-5")}
							{...(!compact ? { "data-agent-composer-dock": "" } : {})}
						>
							{activeError && (
								<div className={cn("mx-auto mb-2 w-full", !compact && "max-w-chat")}>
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
								{...(agent ? { draftPlace: { node, conversation: agent.agentId } } : {})}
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
								{...(agent ? buildAgentLiveComposerProps({ agent, thread: liveThread, ctrl, onPrewarm, onOpenBoard: openBoard, compact }) : {})}
								{...(sandboxPill ? { sandboxPill } : {})}
								{...(agent ? { onSelectContextCategory: setInspectedContextCategory } : {})}
								{...(surfaceChips ? { surfaceChips } : {})}
								{...(onDismissSurfaceChip ? { onDismissSurfaceChip } : {})}
								{...(onConsumeSurfaceChips ? { onConsumeSurfaceChips } : {})}
								{...(onSelectSurfaceChip ? { onSelectSurfaceChip } : {})}
								filePaths={isConversation ? [] : ctrl.resolvedAgentFilePaths}
								{...(!isConversation && ctrl.recentFilePaths && ctrl.recentFilePaths.length > 0
									? { recentFilePaths: ctrl.recentFilePaths }
									: {})}
								filePathsLoading={isConversation ? false : ctrl.agentFilesLoading}
								availableCommands={ctrl.resolvedCommands}
								slashCommandKind={isConversation ? "conversation" : "agent"}
								showHudStrip={!isConversation || Boolean(agent)}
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
							selection={ctrl.inspectedDescendant}
							agentId={agent.agentId}
							thread={liveThread}
							swarmActive={ctrl.swarmActive}
							connected={connected}
							onClose={() => ctrl.setInspectedDescendant(null)}
							onStopTask={onStopTask}
							onSteerWorker={ctrl.handleSteerWorker}
							onOrchestrationCommand={ctrl.handleOrchestrationCommand}
							mutationMeta={ctrl.effectiveMutationMeta}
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
