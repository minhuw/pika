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
import { agentLabel, homePath, type AgentThreadState, type StreamingBashState, type StreamingMessageState } from "../client";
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
import type { NodeFiles } from "../files";
import {
	AgentStreamTargetProvider,
	useAgentStream,
	useAgentStreamSource,
	useOptionalTargetAgentStream,
	type AgentStreamSource,
} from "./AgentStreamContext";
import { ComposerDock, type ComposerDockProps, type ComposerSubmitPayload, type HarnessChangedFileSummary } from "./ComposerDock";
import { DescendantInspector } from "./DescendantInspector";
import { parseCouncils, parseHerderRuns, parseSubagentTree, type DescendantSelection } from "./descendants";
import { FloatingHighlightsCard, type FloatingHighlightsCardProps, type FloatingHighlightsChangedFile } from "./FloatingHighlightsCard";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { isServiceTier } from "./hud/types";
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
	onCloseHighlights?: () => void;
	onReviewChanges?: () => void;
	onConnectProvider?: (providerId?: string) => void;
	onAttach: (agentId: string) => void;
	onDetach: (agentId: string) => void;
	onLoadMore?: (agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (agentId: string, entryId: string) => Promise<string>;
	onCommand: (agentId: string, command: AgentCommand) => Promise<void>;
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
	/** Compact layout for the right-docked `CompanionAgentPane`. */
	compact?: boolean;
	/** Hide the internal thread header when embedded in a Workspace tab whose strip renders agent actions. */
	hideHeader?: boolean;
}

const fileListCache = new WeakMap<NodeFiles, Map<string, Promise<string[]>>>();

export function loadFilePathsCached(files: NodeFiles, root: string): Promise<string[]> {
	let byRoot = fileListCache.get(files);
	if (!byRoot) {
		byRoot = new Map();
		fileListCache.set(files, byRoot);
	}
	let pending = byRoot.get(root);
	if (!pending) {
		pending = files
			.request("fs.list", { root })
			.then((res) => (Array.isArray(res.paths) ? res.paths : []))
			.catch(() => []);
		byRoot.set(root, pending);
	}
	return pending;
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
// =========================================================================

export function ApprovalCard({
	agentId,
	request,
	onRespond,
}: {
	agentId: string;
	request: PendingAgentUIRequest;
	onRespond: (requestId: string, response: AgentUIResponse) => Promise<void>;
}) {
	const [inputValue, setInputValue] = useState(request.method === "editor" ? (request.prefill ?? "") : "");
	const [note, setNote] = useState("");
	const [selectedFindings, setSelectedFindings] = useState<string[]>(() =>
		request.method === "findings_picker"
			? request.payload.findings.filter((f) => f.recommended !== false).map((f) => f.id)
			: [],
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const dirtyRef = useRef(false);
	const prefill = request.method === "editor" ? (request.prefill ?? "") : undefined;

	useEffect(() => {
		if (request.method === "editor" && !dirtyRef.current) {
			setInputValue(prefill ?? "");
		}
	}, [prefill, request.method]);

	const submit = async (response: AgentUIResponse) => {
		setBusy(true);
		setError(undefined);
		try {
			await onRespond(request.id, response);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
			setBusy(false);
		}
	};

	const toggleFinding = (id: string) => {
		setSelectedFindings((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
	};

	return (
		<div
			className="rounded-md border border-yellow-glyph/45 bg-sidebar p-3.5 shadow-sm"
			data-agent-approval={request.id}
			data-agent-id={agentId}
			data-approval-method={request.method}
		>
			<div className="flex items-start justify-between gap-2">
				<div>
					<div className="text-[11px] font-semibold uppercase tracking-wide text-yellow">
						{request.method === "diff_review"
							? "Diff Review"
							: request.method === "findings_picker"
								? "Findings Picker"
								: request.method === "herder_review"
									? `Herder Review${request.payload.kind ? ` · ${request.payload.kind}` : ""}`
									: `Approval required (${request.method})`}
					</div>
					<h3 className="mt-0.5 text-[13.5px] font-semibold text-ink">{request.title || "Agent request"}</h3>
				</div>
				<span className="font-mono text-[10.5px] text-subtle">{request.id}</span>
			</div>

			{request.method === "diff_review" && (
				<div className="mt-2.5 space-y-2.5" data-card-diff-review="">
					<div className="flex flex-wrap items-center gap-2 text-[12px]">
						<code className="code-chip font-mono">{request.payload.path}</code>
						{request.payload.tool && <Pill>{request.payload.tool}</Pill>}
						{request.payload.existed === false && <Pill tone="green">new file</Pill>}
					</div>
					{request.payload.lintError && (
						<div className="rounded-sm border border-red/30 bg-red/10 px-2.5 py-1.5 text-[12px] text-red">
							{request.payload.lintError}
						</div>
					)}
					{request.payload.diff ? (
						<pre className="max-h-72 overflow-auto rounded-sm border border-line bg-page p-2.5 font-mono text-[11.5px] leading-relaxed">
							{request.payload.diff}
						</pre>
					) : (
						<div className="grid gap-2 md:grid-cols-2">
							<div>
								<div className="mb-1 text-[11px] font-medium text-subtle">Before</div>
								<pre className="max-h-60 overflow-auto rounded-sm border border-line bg-page p-2 font-mono text-[11px]">
									{request.payload.before || "(empty)"}
								</pre>
							</div>
							<div>
								<div className="mb-1 text-[11px] font-medium text-subtle">After</div>
								<pre className="max-h-60 overflow-auto rounded-sm border border-line bg-page p-2 font-mono text-[11px]">
									{request.payload.after || "(empty)"}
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
						className="h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[12.5px] text-ink outline-none focus:border-accent"
						data-diff-review-note=""
					/>
					<div className="flex flex-wrap gap-2">
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "apply", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.primary, "h-7 text-[12.5px]")}
							data-diff-apply=""
						>
							Apply
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "approve", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.secondary, "h-7 text-[12.5px]")}
							data-diff-approve=""
						>
							Approve
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "reject", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.secondary, "h-7 text-[12.5px] text-red")}
							data-diff-reject=""
						>
							Reject
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ cancelled: true })}
							className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
							data-approval-cancel=""
						>
							Cancel
						</button>
					</div>
				</div>
			)}

			{request.method === "findings_picker" && (
				<div className="mt-2.5 space-y-2.5" data-card-findings-picker="">
					{request.payload.title && <p className="text-[12.5px] text-muted">{request.payload.title}</p>}
					<ul className="max-h-64 space-y-1.5 overflow-y-auto">
						{request.payload.findings.map((finding) => {
							const checked = selectedFindings.includes(finding.id);
							return (
								<li key={finding.id} className="rounded-sm border border-line bg-page px-2.5 py-2">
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
											<span className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-medium text-ink">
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
						className="h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[12.5px] text-ink outline-none focus:border-accent"
						data-findings-note=""
					/>
					<div className="flex flex-wrap gap-2">
						<button
							type="button"
							disabled={busy}
							onClick={() =>
								void submit({ selected: selectedFindings, ...(note.trim() ? { note: note.trim() } : {}) })
							}
							className={cx(BUTTON.primary, "h-7 text-[12.5px]")}
							data-findings-submit=""
						>
							Apply Selected ({selectedFindings.length})
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ cancelled: true })}
							className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
							data-approval-cancel=""
						>
							Cancel
						</button>
					</div>
				</div>
			)}

			{request.method === "herder_review" && (
				<div className="mt-2.5 space-y-2.5" data-card-herder-review="">
					{(request.payload.markdown || request.payload.body || request.payload.summary) && (
						<div className="max-h-72 overflow-y-auto rounded-sm border border-line bg-page p-3 text-[13px]">
							<Markdown text={request.payload.markdown ?? request.payload.body ?? request.payload.summary ?? ""} />
						</div>
					)}
					{request.payload.footerNote && <p className="text-[11.5px] text-subtle">{request.payload.footerNote}</p>}
					{request.payload.allowNote !== false && (
						<input
							type="text"
							value={note}
							onChange={(e) => setNote(e.target.value)}
							placeholder="Optional feedback or revision note…"
							disabled={busy}
							aria-label="Herder review note"
							className="h-8 w-full rounded-[4px] border border-line-strong bg-page px-2.5 text-[12.5px] text-ink outline-none focus:border-accent"
							data-herder-review-note=""
						/>
					)}
					<div className="flex flex-wrap gap-2">
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "approve", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.primary, "h-7 text-[12.5px]")}
							data-herder-approve=""
						>
							Approve
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ choice: "reject", ...(note.trim() ? { note: note.trim() } : {}) })}
							className={cx(BUTTON.secondary, "h-7 text-[12.5px] text-red")}
							data-herder-reject=""
						>
							Reject
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ cancelled: true })}
							className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
							data-approval-cancel=""
						>
							Cancel
						</button>
					</div>
				</div>
			)}

			{request.method === "confirm" && request.message && (
				<p className="mt-1.5 whitespace-pre-wrap text-[12.5px] text-muted">{request.message}</p>
			)}
			{request.method === "select" && (
				<div className="mt-2.5 flex flex-wrap gap-1.5">
					{request.options.map((opt) => (
						<button
							key={opt}
							type="button"
							disabled={busy}
							onClick={() => void submit({ value: opt })}
							className={cx(BUTTON.secondary, "h-7 text-[12.5px]")}
							data-approval-option={opt}
						>
							{opt}
						</button>
					))}
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ cancelled: true })}
						className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
						data-approval-cancel=""
					>
						Cancel
					</button>
				</div>
			)}
			{request.method === "confirm" && (
				<div className="mt-3 flex flex-wrap gap-2">
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ confirmed: true })}
						className={cx(BUTTON.primary, "h-7 text-[12.5px]")}
						data-approval-approve=""
					>
						Approve
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ confirmed: false })}
						className={cx(BUTTON.secondary, "h-7 text-[12.5px]")}
						data-approval-deny=""
					>
						Deny
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ cancelled: true })}
						className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
						data-approval-cancel=""
					>
						Cancel
					</button>
				</div>
			)}
			{request.method === "input" && (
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
						placeholder={request.placeholder ?? "Enter response…"}
						disabled={busy}
						onChange={(event) => {
							dirtyRef.current = true;
							setInputValue(event.target.value);
						}}
						className="h-8 min-w-0 flex-1 rounded-[4px] border border-line-strong bg-page px-2.5 text-[13px] text-ink outline-none focus:border-accent"
						data-approval-input=""
					/>
					<button type="submit" disabled={busy} className={cx(BUTTON.primary, "h-8 text-[12.5px]")} data-approval-submit="">
						Submit
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit({ cancelled: true })}
						className={cx(BUTTON.quiet, "h-8 text-[12.5px]")}
						data-approval-cancel=""
					>
						Cancel
					</button>
				</form>
			)}
			{request.method === "editor" && (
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
						className="w-full rounded-[4px] border border-line-strong bg-page p-2 font-mono text-[12.5px] text-ink outline-none focus:border-accent"
						data-approval-editor=""
					/>
					<div className="flex gap-2">
						<button type="submit" disabled={busy} className={cx(BUTTON.primary, "h-7 text-[12.5px]")} data-approval-submit="">
							Submit
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => void submit({ cancelled: true })}
							className={cx(BUTTON.quiet, "h-7 text-[12.5px]")}
							data-approval-cancel=""
						>
							Cancel
						</button>
					</div>
				</form>
			)}
			{error && (
				<p role="alert" className="mt-2 text-[12px] text-red" data-approval-error="">
					{error}
				</p>
			)}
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
				"group/entry space-y-2 py-1 font-reading text-ink",
				compact ? "text-[13.5px] leading-[1.58]" : "text-[15px] leading-[1.68]",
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
				className="relative mt-1.5 flex h-[20px] items-center"
				data-assistant-footer-slot={streaming ? "streaming" : "settled"}
			>
				<span
					aria-hidden={!streaming}
					className={cx(
						"inline-flex h-[20px] items-center gap-1.5 text-[11px] leading-none text-subtle transition-opacity duration-(--dur-micro) ease-(--ease-standard) motion-reduce:transition-none",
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
							className="mt-0 h-[20px]"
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
			<div
				className={cx(
					"group/entry ml-auto max-w-[85%] rounded-[16px] bg-[var(--ws-subtle,var(--color-soft))] px-4 py-2.5 font-reading text-ink",
					compact ? "text-[13.5px] leading-[1.55]" : "text-[15px] leading-[1.6]",
				)}
				data-agent-user-prompt=""
				data-entry-id={rec.id}
			>
				{text && <p className="whitespace-pre-wrap">{text}</p>}
				{images.length > 0 && <p className="mt-1 text-[11.5px] text-muted">{images.length} attached image(s)</p>}
				<EntryActionBar
					entryId={rec.id}
					copyTextValue={text || undefined}
					connected={connected}
					onFork={onFork}
					onNavigateTree={onNavigateTree}
				/>
			</div>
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
				className="hud-pop pointer-events-auto inline-flex h-[28px] items-center gap-1.5 rounded-[6px] border border-menu-line bg-float px-2.5 text-[12px] font-medium text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))] transition-[background-color,border-color,color,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent active:scale-[var(--scale-press)] motion-reduce:transition-none"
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

	const isEmpty =
		!hasVisibleEntries &&
		visibleOptimisticPrompts.length === 0 &&
		liveStreamingMessages.length === 0 &&
		liveBashExecutions.length === 0;
	const showAttaching = useDelayedPending(attaching && isEmpty);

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
		} else {
			const entryKey = handoffKeys.get(item.entry.id) ?? item.entry.id;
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

	for (const prompt of visibleOptimisticPrompts) {
		nodes.push(
			<div
				key={prompt.id}
				className={cx(
					"pika-bubble-morph ml-auto max-w-[85%] rounded-[16px] bg-[var(--ws-subtle,var(--color-soft))] px-4 py-2.5 font-reading text-ink",
					compact ? "text-[13.5px] leading-[1.55]" : "text-[15px] leading-[1.6]",
				)}
				data-agent-user-prompt=""
				{...(surface === "conversation"
					? { "data-conversation-optimistic-prompt": prompt.id }
					: { "data-agent-optimistic-prompt": prompt.id })}
			>
				<p className="whitespace-pre-wrap">{prompt.text}</p>
				{prompt.imageCount > 0 && <p className="mt-1 text-[12px] text-muted">{prompt.imageCount} attached image(s)</p>}
			</div>,
		);
	}

	if (visibleOptimisticPrompts.length > 0 && liveStreamingMessages.length === 0 && liveBashExecutions.length === 0) {
		nodes.push(
			<div
				key="__pending-status__"
				className="row-in inline-flex items-center gap-2 py-1 text-[12.5px] text-subtle"
				{...(surface === "conversation"
					? { "data-conversation-pending-status": "" }
					: { "data-agent-pending-status": "" })}
			>
				<StatusGlyph mark="working" size={11} />
				<span>{visibleOptimisticPrompts.some((p) => p.waking) ? pendingWakingLabel : pendingThinkingLabel}</span>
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

	return <>{nodes}</>;
});

function LiveDescendantInspector({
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
					disabled={!connected}
					onClick={() => void onCommand(agent.agentId, { type: "compact" }).catch(reportError)}
					data-agent-compact=""
				>
					Compact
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

export interface OptimisticUserPrompt {
	id: string;
	agentId: string;
	text: string;
	imageCount: number;
	baselineEntryCount: number;
	waking: boolean;
	settled: boolean;
}

/**
 * Reconciles pending optimistic user prompt bubbles against newly arrived `SessionEntry` records so
 * submitted prompts appear at 0 ms and seamlessly hand off to persisted entries with zero duplication.
 */
export function filterUnmatchedOptimisticPrompts(
	prompts: readonly OptimisticUserPrompt[],
	agentId: string | undefined,
	entries: readonly AgentAttachEntry[],
): OptimisticUserPrompt[] {
	if (!agentId || prompts.length === 0) return [];
	const forAgent = prompts.filter((p) => p.agentId === agentId);
	if (forAgent.length === 0) return [];

	const minBaseline = Math.min(...forAgent.map((p) => p.baselineEntryCount));
	const start = entries.length >= minBaseline ? minBaseline : 0;
	const newUserEntries: Array<{ idx: number; text: string }> = [];
	const newAssistantIndices: number[] = [];

	for (let i = start; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry || isOversizedStub(entry)) continue;
		const rec = entry as SessionEntryRecord;
		const msg = asRecord(rec.message);
		if (msg?.role === "user") {
			const { text } = extractTextFromContent(msg.content);
			newUserEntries.push({ idx: i, text: text.trim() });
		} else if (msg?.role === "assistant") {
			newAssistantIndices.push(i);
		}
	}

	const consumed = new Array<boolean>(newUserEntries.length).fill(false);
	const remaining: OptimisticUserPrompt[] = [];

	for (const p of forAgent) {
		const target = p.text.trim();
		const exactIdx = newUserEntries.findIndex(
			(item, pos) => !consumed[pos] && item.idx >= p.baselineEntryCount && item.text === target,
		);
		if (exactIdx >= 0) {
			consumed[exactIdx] = true;
			continue;
		}
		if (p.settled) {
			const fallbackUserIdx = newUserEntries.findIndex((item, pos) => !consumed[pos] && item.idx >= p.baselineEntryCount);
			if (fallbackUserIdx >= 0) {
				consumed[fallbackUserIdx] = true;
				continue;
			}
			if (newAssistantIndices.some((idx) => idx >= p.baselineEntryCount)) {
				continue;
			}
		}
		remaining.push(p);
	}

	return remaining;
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
	onCloseHighlights,
	onReviewChanges,
	onConnectProvider,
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
	surfaceChips,
	onDismissSurfaceChip,
	telemetry,
	serviceTier,
	onChangeServiceTier,
	chatrooms,
	onSelectChatroom,
	streamSource,
	compact = false,
	hideHeader = false,
}: AgentThreadViewProps) {
	const hudCtx = useHudTelemetry();
	const resolvedStreamSource = useAgentStreamSource(streamSource);
	const agentId = agent?.agentId;
	const agentCwd = agent?.cwd;
	const attachAgent = useEffectEvent((_targetNode: string, id: string) => onAttach(id));
	const detachAgent = useEffectEvent((_targetNode: string, id: string) => onDetach(id));
	useEffect(() => {
		if (!connected || !agentId) return;
		attachAgent(node, agentId);
		return () => detachAgent(node, agentId);
	}, [agentId, connected, node]);

	const [sending, setSending] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [loadingEntries, setLoadingEntries] = useState<ReadonlySet<string>>(() => new Set());
	const [commandError, setCommandError] = useState<string>();
	const [modelPrefs, setModelPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [pendingModel, setPendingModel] = useState<{ agentId: string; provider: string; modelId: string; seq: number } | null>(null);
	const [pendingThinking, setPendingThinking] = useState<{ agentId: string; level: AgentThinkingLevel; seq: number } | null>(null);
	const [optimisticPrompts, setOptimisticPrompts] = useState<OptimisticUserPrompt[]>([]);
	const [loadedFiles, setLoadedFiles] = useState<{ cwd: string; paths: string[] } | null>(null);
	const [localHighlightsOpen, setLocalHighlightsOpen] = useState(true);
	const [inspectedDescendant, setInspectedDescendant] = useState<DescendantSelection | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const prevAgentIdRef = useRef(agentId);
	const configSeqRef = useRef(0);

	useEffect(() => {
		if (prevAgentIdRef.current !== agentId) {
			prevAgentIdRef.current = agentId;
			setSending(false);
			setCommandError(undefined);
			setPendingModel(null);
			setPendingThinking(null);
			setOptimisticPrompts([]);
			setInspectedDescendant(null);
			setModelPrefs(loadModelPreferences());
		}
	}, [agentId]);

	const streamTarget = useMemo(
		() => (resolvedStreamSource && agentId ? { source: resolvedStreamSource, node, agentId } : null),
		[agentId, node, resolvedStreamSource],
	);

	const modeLabel = useMemo(() => {
		const modes = (agent?.sessionModes ?? []).map((mode) => mode.trim().toLowerCase()).filter(Boolean);
		const labels: string[] = [modes.includes("selfdrive") ? "Selfdrive" : "Interactive"];
		for (const mode of modes) {
			if (mode === "selfdrive" || mode === "interactive") continue;
			const pretty = mode[0]!.toUpperCase() + mode.slice(1);
			if (!labels.includes(pretty)) labels.push(pretty);
		}
		return labels.join(" · ");
	}, [agent?.sessionModes]);

	// Lazily load file paths for `@file` mention autocomplete via `fs.list(agent.cwd)` when not explicitly provided.
	useEffect(() => {
		if (filePaths !== undefined || !connected || !files || !agentCwd) return;
		let cancelled = false;
		void loadFilePathsCached(files, agentCwd).then((paths) => {
			if (!cancelled) setLoadedFiles({ cwd: agentCwd, paths });
		});
		return () => {
			cancelled = true;
		};
	}, [agentCwd, connected, filePaths, files]);

	const entries = thread?.entries ?? [];
	const fallbackStreamingMessages = thread?.streamingMessages ?? [];
	const fallbackBashExecutions = thread?.bashExecutions ?? [];
	const notices = thread?.notices ?? [];
	const pendingRequests = useMemo(() => agent?.pendingRequests ?? [], [agent?.pendingRequests]);
	const grouped = useMemo(() => groupTranscriptEntries(entries), [entries]);
	const hasVisibleEntries = useMemo(() => hasVisibleTranscriptItems(grouped), [grouped]);
	const visibleOptimisticPrompts = useMemo(
		() => filterUnmatchedOptimisticPrompts(optimisticPrompts, agentId, entries),
		[optimisticPrompts, agentId, entries],
	);

	useEffect(() => {
		if (optimisticPrompts.length === 0) return;
		if (visibleOptimisticPrompts.length < optimisticPrompts.length) {
			setOptimisticPrompts(visibleOptimisticPrompts);
		}
	}, [optimisticPrompts.length, visibleOptimisticPrompts]);

	const showLoadingMore = useDelayedPending(loadingMore);
	const anchorThreadKey = agentId ? `${node}:${agentId}:${thread?.sessionId ?? agent?.sessionId ?? ""}` : null;
	useLoadMoreScrollAnchor(scrollRef, entries[0]?.id ?? null, entries.length, anchorThreadKey);
	const { isDetached, hasUnread, scrollToBottom, onContentMutate } = useStickyScroll({
		scrollRef,
		contentRef,
		threadKey: agentId ? `${node}:${agentId}` : null,
		enabled: Boolean(agentId),
	});

	const prevTranscriptRef = useRef<{ key: string | null; count: number }>({ key: null, count: 0 });
	useEffect(() => {
		const nextCount = grouped.length + visibleOptimisticPrompts.length + pendingRequests.length;
		if (prevTranscriptRef.current.key === anchorThreadKey && nextCount > prevTranscriptRef.current.count) {
			onContentMutate();
		}
		prevTranscriptRef.current = { key: anchorThreadKey, count: nextCount };
	}, [anchorThreadKey, grouped.length, onContentMutate, pendingRequests.length, visibleOptimisticPrompts.length]);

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
			if (!agentId || !onReadEntry) return;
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
				setCommandError(failure instanceof Error ? failure.message : String(failure));
			} finally {
				setLoadingEntries((prev) => {
					const next = new Set(prev);
					next.delete(entryId);
					return next;
				});
			}
		},
		[agentId, onReadEntry],
	);

	const handleReadEntryAction = useMemo(
		() => (onReadEntry ? (id: string) => void handleReadEntry(id) : undefined),
		[handleReadEntry, onReadEntry],
	);

	const handleStreamMutate = useCallback(() => {
		onContentMutate();
	}, [onContentMutate]);

	if (!agent) {
		return (
			<div className="flex flex-1 items-center justify-center p-8 text-[13px] text-subtle" data-agent-missing="">
				Agent session is not available on {nodeName}.
			</div>
		);
	}

	const runState = thread?.runState ?? agent.runState;
	const running = runState === "running" || runState === "waiting_approval" || runState === "queued";
	const interrupted = runState === "interrupted" || Boolean(thread?.hostExit);
	const attaching = connected && thread === undefined && runState !== "hibernated";
	const activePendingModel = pendingModel && pendingModel.agentId === agent.agentId ? pendingModel : null;
	const activePendingThinking = pendingThinking && pendingThinking.agentId === agent.agentId ? pendingThinking : null;
	const displayProvider = activePendingModel ? activePendingModel.provider : agent.provider;
	const displayModelId = activePendingModel ? activePendingModel.modelId : agent.model;
	const activeThinking = activePendingThinking
		? activePendingThinking.level
		: isThinkingLevel(agent.thinking)
			? agent.thinking
			: undefined;
	const resolvedFilePaths = filePaths ?? (loadedFiles?.cwd === agent.cwd ? loadedFiles.paths : []);

	const handleSelectModel = (nextProvider: string, nextModelId: string) => {
		const targetAgentId = agent.agentId;
		const seq = ++configSeqRef.current;
		setModelPrefs((current) => saveLastSelection({ provider: nextProvider, modelId: nextModelId }, current));
		setPendingModel({ agentId: targetAgentId, provider: nextProvider, modelId: nextModelId, seq });
		void runCmd({ type: "set_model", provider: nextProvider, modelId: nextModelId }).finally(() => {
			setPendingModel((cur) => (cur && cur.seq === seq ? null : cur));
		});
	};

	const handleSelectThinking = (level: AgentThinkingLevel) => {
		const targetAgentId = agent.agentId;
		const seq = ++configSeqRef.current;
		setModelPrefs((current) => saveLastSelection({ thinking: level }, current));
		setPendingThinking({ agentId: targetAgentId, level, seq });
		void runCmd({ type: "set_thinking_level", level }).finally(() => {
			setPendingThinking((cur) => (cur && cur.seq === seq ? null : cur));
		});
	};

	const handleToggleSelfdrive = () => {
		void runCmd({ type: "prompt", message: "/selfdrive" });
	};

	const handleComposerSubmit = async (payload: ComposerSubmitPayload) => {
		const attachedImages = payload.images.length > 0 ? payload.images : undefined;
		const command: AgentCommand = running
			? { type: payload.delivery, message: payload.message, ...(attachedImages ? { images: attachedImages } : {}) }
			: { type: "prompt", message: payload.message, ...(attachedImages ? { images: attachedImages } : {}) };
		const isSlashCommand = payload.message.trim().startsWith("/");
		const optId = isSlashCommand ? undefined : `opt-${Date.now()}-${++configSeqRef.current}`;
		if (optId) {
			setOptimisticPrompts((prev) => [
				...prev,
				{
					id: optId,
					agentId: agent.agentId,
					text: payload.message,
					imageCount: payload.images.length,
					baselineEntryCount: entries.length,
					waking: runState === "hibernated" || runState === "interrupted" || runState === "queued",
					settled: false,
				},
			]);
			onContentMutate({ forcePin: true });
		}
		setSending(true);
		setCommandError(undefined);
		try {
			await onCommand(agent.agentId, command);
			if (optId) {
				setOptimisticPrompts((prev) => prev.map((item) => (item.id === optId ? { ...item, settled: true } : item)));
			}
		} catch (failure) {
			if (optId) {
				setOptimisticPrompts((prev) => prev.filter((item) => item.id !== optId));
			}
			setCommandError(failure instanceof Error ? failure.message : String(failure));
			throw failure;
		} finally {
			setSending(false);
		}
	};

	const handleLoadMore = async () => {
		if (!onLoadMore || !entries[0] || loadingMore) return;
		setLoadingMore(true);
		setCommandError(undefined);
		try {
			await onLoadMore(agent.agentId, entries[0].id);
		} catch (failure) {
			setCommandError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setLoadingMore(false);
		}
	};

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

	const effectiveHighlightsOpen = highlightsOpen ?? localHighlightsOpen;
	const handleCloseHighlights = onCloseHighlights ?? (() => setLocalHighlightsOpen(false));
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
	const resolvedChatrooms =
		chatrooms ??
		hudCtx?.chatrooms ??
		(resolvedTelemetry && typeof resolvedTelemetry === "object" && "chatrooms" in resolvedTelemetry
			? (resolvedTelemetry as { chatrooms?: HighlightsChatroomsProp }).chatrooms
			: undefined);
	const resolvedOnSelectChatroom = onSelectChatroom ?? hudCtx?.onSelectChatroom;
	const composerHudProps = {
		...(resolvedTelemetry !== undefined ? { telemetry: resolvedTelemetry } : {}),
		...(resolvedServiceTier !== undefined ? { serviceTier: resolvedServiceTier } : {}),
		...(resolvedOnChangeServiceTier ? { onChangeServiceTier: resolvedOnChangeServiceTier } : {}),
	} as unknown as Partial<ComposerDockProps>;
	const highlightsHudProps = {
		...(resolvedChatrooms !== undefined ? { chatrooms: resolvedChatrooms } : {}),
		...(resolvedOnSelectChatroom ? { onSelectChatroom: resolvedOnSelectChatroom } : {}),
	} as unknown as Partial<FloatingHighlightsCardProps>;

	return (
		<AgentStreamTargetProvider value={streamTarget}>
		<div
			className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--ws-inset,var(--color-page))] text-ink"
			data-agent-thread={agent.agentId}
			data-agent-status={runState}
			aria-label={agentLabel(agent)}
		>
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
							onCommand={async (id, command) => {
								setCommandError(undefined);
								await onCommand(id, command);
							}}
							onStop={async (id, signal) => {
								setCommandError(undefined);
								await onStop(id, signal);
							}}
							{...(onArchive
								? {
										onArchive: async (id, archived) => {
											setCommandError(undefined);
											await onArchive(id, archived);
										},
									}
								: {})}
							{...(onDelete ? { onDelete } : {})}
							onError={(failure) => setCommandError(failure instanceof Error ? failure.message : String(failure))}
						/>
					</div>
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
									disabled={!connected || sending}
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
				<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
					<FloatingHighlightsCard
						open={effectiveHighlightsOpen}
						onClose={handleCloseHighlights}
						modeLabel={modeLabel}
						runState={runState}
						contextUsage={agent.contextUsage}
						subagentsTelemetry={thread?.subagentsTelemetry}
						herderRuns={thread?.herderRuns}
						councils={thread?.councils}
						processes={thread?.processes}
						changedFiles={changedFileItems}
						onSelectChangedFile={onSelectChangedFile}
						onSelectDescendant={setInspectedDescendant}
						{...(onStopTask ? { onStopTask: (target) => onStopTask(agent.agentId, target) } : {})}
						{...highlightsHudProps}
						connected={connected}
						className="absolute top-3 right-5 z-20 max-h-[calc(100%-24px)] overflow-y-auto max-lg:hidden"
					/>

					<div
						ref={scrollRef}
						className={cx(
							"min-h-0 flex-1 overflow-y-auto select-text",
							compact ? "px-3 py-3" : "px-5 py-5",
							!compact && effectiveHighlightsOpen && !inspectedDescendant && "lg:pr-[276px] 2xl:pr-5",
						)}
						data-agent-stream=""
					>
						<div ref={contentRef} className={cx("mx-auto flex w-full flex-col", compact ? "gap-3" : "max-w-[780px] gap-5")}>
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
								key={`${node}:${agent.agentId}`}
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
							/>

							{notices.map((n) => (
								<Callout key={n.id} tone={n.tone === "error" ? "red" : undefined} title={n.title}>
									{n.message}
								</Callout>
							))}

							{pendingRequests.length > 0 && (
								<div className="space-y-2" data-agent-approvals="">
									{pendingRequests.map((request) => (
										<ApprovalCard
											key={`${agent.agentId}:${request.id}`}
											agentId={agent.agentId}
											request={request}
											onRespond={(requestId, response) => onRespond(agent.agentId, requestId, response)}
										/>
									))}
								</div>
							)}
						</div>
					</div>
					<JumpToBottomChip visible={isDetached} hasUnread={hasUnread} onClick={() => scrollToBottom()} />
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

			<div className={cx("shrink-0 bg-[var(--ws-inset,var(--color-page))]", compact ? "px-3 pt-1.5 pb-3" : "px-5 pt-2 pb-4")}>
				{commandError && (
					<div className={cx("mx-auto mb-1.5 w-full px-1", !compact && "max-w-[780px]")}>
						<p role="alert" className="text-[12px] text-red" data-agent-command-error="">
							{commandError}
						</p>
					</div>
				)}
				<ComposerDock
					key={agent.agentId}
					providers={providers}
					provider={displayProvider}
					modelId={displayModelId}
					switchingModel={activePendingModel !== null}
					onSelectModel={handleSelectModel}
					canManageProviders={clientRole === "admin"}
					onConnectProvider={onConnectProvider}
					thinking={activeThinking}
					onThinkingChange={handleSelectThinking}
					sessionModes={agent.sessionModes}
					onToggleSelfdrive={handleToggleSelfdrive}
					contextUsage={agent.contextUsage}
					onCompact={() => void runCmd({ type: "compact" })}
					changedFiles={compact ? undefined : changedFiles}
					onReviewChanges={onReviewChanges}
					{...(surfaceChips ? { surfaceChips } : {})}
					{...(onDismissSurfaceChip ? { onDismissSurfaceChip } : {})}
					filePaths={resolvedFilePaths}
					availableCommands={thread?.availableCommands}
					running={running}
					sending={sending}
					disabled={!connected}
					onSubmit={handleComposerSubmit}
					onAbort={() => void runCmd({ type: "abort" })}
					modelPreferences={modelPrefs}
					onModelPreferencesChange={setModelPrefs}
					compact={compact}
					{...composerHudProps}
					{...(compact ? { className: "max-w-none" } : {})}
				/>
			</div>
		</div>
		</AgentStreamTargetProvider>
	);
}
