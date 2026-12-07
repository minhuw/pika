/**
 * Whisper-light floating Highlights card for `agent-mode` (`docs/specs/DESIGN.workspace.v2.md` §3.1).
 *
 * Modular hairline-divided floating panel inspired by clean desktop side-overview surfaces:
 * - Quiet UI-sans (`--font-sans`) section titles paired with inline soft count pills.
 * - Crisp `Google Sans` (`--font-reading`) content rows with delicate 14px outline icons.
 * - Semantic green/red diff counts, click-to-collapse sections, and `See all` progressive disclosure.
 */

import { type ReactNode, useState } from "react";
import { cx } from "../../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui-shadcn/collapsible";
import { sanitize, type AgentRunState, type AgentStopTaskResult, type StopTaskTarget } from "../contract";
import { stopTaskTargetKey, type AgentMutationMeta } from "../optimistic-ledger";
import { tip } from "../chrome/Tooltips";
import { useOptionalTargetAgentStream, type AgentStreamTarget } from "./AgentStreamContext";
import type { HarnessContextUsage } from "./ComposerDock";
import { parseCouncils, parseHerderRuns, parseSubagentTree, type DescendantSelection } from "./descendants";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { fmtRelativeTime, type AgentChatroomSummary } from "./hud/types";
import { formatContextWindow } from "./modelPreferences";
import { WorkingRing } from "./status";

const MAX_PREVIEW_ROWS = 4;

type CollapsibleSectionKey = "chatrooms" | "subagents" | "councils" | "tasks" | "changes";

export interface FloatingHighlightsChangedFile {
	path: string;
	insertions?: number;
	deletions?: number;
}

export interface FloatingHighlightsCardProps {
	open: boolean;
	onClose: () => void;
	modeLabel?: string;
	runState?: AgentRunState | string;
	contextUsage?: HarnessContextUsage;
	/** Active relay chatrooms rendered above Subagents and Changes. */
	chatrooms?: readonly AgentChatroomSummary[];
	onSelectChatroom?: (room: string) => void;
	subagentsTelemetry?: Record<string, unknown>;
	herderRuns?: Readonly<Record<string, Record<string, unknown>>>;
	councils?: Readonly<Record<string, Record<string, unknown>>>;
	processes?: readonly Record<string, unknown>[];
	changedFiles?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void;
	/** Opens the read-only DescendantInspector for any clicked Subagent, Herder run/step, or Council/advisor. */
	onSelectDescendant?: (selection: DescendantSelection) => void;
	/** Typed Stop control dispatched from run/deliberation headers. */
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	/** Per-agent optimistic mutation metadata from `NodesClient` (guards `stoppingTasks` double-clicks). */
	mutationMeta?: AgentMutationMeta;
	/** Optional explicit stream target override (defaults to enclosing `AgentStreamTargetProvider`). */
	streamTarget?: AgentStreamTarget | null;
	connected?: boolean;
	className?: string;
}

function strOf(obj: Record<string, unknown>, ...keys: string[]): string {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) return sanitize(value.trim());
	}
	return "";
}

function basenameOf(path: string): string {
	const clean = sanitize(path.trim());
	const parts = clean.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] ?? clean;
}

function formatRunState(state: string): { label: string; dotClass: string } {
	switch (state) {
		case "running":
			return { label: "Working", dotClass: "bg-blue-glyph" };
		case "waiting_input":
			return { label: "Needs input", dotClass: "bg-yellow-glyph" };
		case "waiting_approval":
			return { label: "Waiting approval", dotClass: "bg-yellow-glyph" };
		case "idle":
			return { label: "Idle", dotClass: "bg-subtle" };
		case "interrupted":
			return { label: "Interrupted", dotClass: "bg-yellow-glyph" };
		case "hibernated":
			return { label: "Hibernated", dotClass: "bg-subtle" };
		case "queued":
			return { label: "Queued", dotClass: "bg-muted" };
		default:
			return { label: state, dotClass: "bg-subtle" };
	}
}

function statusDotTone(status: string): string {
	const lower = status.toLowerCase();
	if (lower === "failed" || lower === "error") return "bg-red-glyph";
	if (lower === "done" || lower === "completed" || lower === "ok" || lower === "passed") return "bg-green-glyph";
	if (lower === "waiting" || lower === "waiting_input" || lower === "waiting_approval") return "bg-yellow-glyph";
	if (lower === "running" || lower === "working" || lower === "active") return "bg-blue-glyph";
	return "bg-subtle";
}

function statusTextTone(status: string): string {
	const lower = status.toLowerCase();
	if (lower === "failed" || lower === "error") return "text-red";
	if (lower === "done" || lower === "completed" || lower === "ok" || lower === "passed") return "text-green";
	return "text-subtle";
}

function CloseGlyph() {
	return (
		<svg
			width={12}
			height={12}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0"
			aria-hidden="true"
		>
			<path d="M18 6 6 18M6 6l12 12" />
		</svg>
	);
}

function ModeGlyph() {
	return (
		<svg
			width={14}
			height={14}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0 text-muted"
			aria-hidden="true"
		>
			<circle cx="12" cy="12" r="9" />
			<polygon points="15.8 8.2 13.8 13.8 8.2 15.8 10.2 10.2 15.8 8.2" />
		</svg>
	);
}

function FileDiffGlyph() {
	return (
		<svg
			width={14}
			height={14}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0 text-muted"
			aria-hidden="true"
		>
			<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5Z" />
			<path d="M14 2v6h6" />
			<path d="M9 13h6M12 10v6" />
		</svg>
	);
}

function TerminalPromptGlyph() {
	return (
		<svg
			width={14}
			height={14}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0 text-subtle"
			aria-hidden="true"
		>
			<polyline points="5 17 11 11 5 5" />
			<line x1="12.5" y1="18" x2="19.5" y2="18" />
		</svg>
	);
}

function WorkflowRunGlyph() {
	return (
		<svg
			width={14}
			height={14}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0 text-muted"
			aria-hidden="true"
		>
			<rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
			<path d="M8 9.5h8M8 14.5h5" />
		</svg>
	);
}

function SubagentGlyph() {
	return (
		<svg
			width={14}
			height={14}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0 text-muted"
			aria-hidden="true"
		>
			<circle cx="6.5" cy="6.5" r="2.5" />
			<circle cx="17.5" cy="17.5" r="2.5" />
			<path d="M6.5 9v5.5a3 3 0 0 0 3 3H15" />
		</svg>
	);
}

function CouncilGlyph() {
	return (
		<svg
			width={14}
			height={14}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0 text-muted"
			aria-hidden="true"
		>
			<path d="M21 15a2 2 0 0 1-2 2H8l-4 3V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z" />
		</svg>
	);
}

function ChatroomGlyph() {
	return (
		<svg
			width={14}
			height={14}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0 text-muted"
			aria-hidden="true"
		>
			<line x1="9.5" y1="4.5" x2="7.5" y2="19.5" />
			<line x1="16.5" y1="4.5" x2="14.5" y2="19.5" />
			<line x1="4.5" y1="9.5" x2="19.5" y2="9.5" />
			<line x1="3.5" y1="15" x2="18.5" y2="15" />
		</svg>
	);
}

function ContextRing({ percent }: { percent: number }) {
	const pct = Math.max(0, Math.min(100, Math.round(percent)));
	const radius = 5.2;
	const circumference = 2 * Math.PI * radius;
	const dashOffset = circumference * (1 - pct / 100);
	return (
		<svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true" className="shrink-0 -rotate-90 text-muted">
			<circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity={0.22} strokeWidth={1.5} />
			<circle
				cx="7"
				cy="7"
				r={radius}
				fill="none"
				stroke="currentColor"
				strokeWidth={1.5}
				strokeLinecap="round"
				strokeDasharray={circumference}
				strokeDashoffset={dashOffset}
			/>
		</svg>
	);
}

function StopMiniGlyph() {
	return (
		<svg width={9} height={9} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
			<rect x="2.5" y="2.5" width="7" height="7" rx="1.2" />
		</svg>
	);
}

function DiffStatBadges({ insertions, deletions }: { insertions: number | undefined; deletions: number | undefined }) {
	const hasIns = typeof insertions === "number" && Number.isFinite(insertions) && insertions > 0;
	const hasDel = typeof deletions === "number" && Number.isFinite(deletions) && deletions > 0;
	if (!hasIns && !hasDel) return null;
	return (
		<span className="shrink-0 font-sans text-[11.5px] font-medium tnum">
			{hasIns && <span className="text-green">+{insertions}</span>}
			{hasIns && hasDel ? " " : null}
			{hasDel && <span className="text-red">-{deletions}</span>}
		</span>
	);
}

function CountPill({ count }: { count: number }) {
	return (
		<span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--ws-hover,var(--color-hover))] px-1.5 font-sans text-[10.5px] font-medium text-subtle tnum">
			{count}
		</span>
	);
}

function SectionHeader({
	title,
	count,
	toggleKey,
	collapsible = false,
	right,
}: {
	title: string;
	count?: number;
	toggleKey?: CollapsibleSectionKey;
	collapsible?: boolean;
	right?: ReactNode;
}) {
	const label = (
		<span className="inline-flex min-w-0 items-center gap-2">
			<h3 className="font-sans text-[12px] font-medium tracking-[-0.005em] text-subtle">{title}</h3>
			{typeof count === "number" && <CountPill count={count} />}
		</span>
	);

	return (
		<div className="flex items-center justify-between gap-2">
			{collapsible ? (
				<CollapsibleTrigger
					type="button"
					data-highlights-toggle={toggleKey}
					className="group/hdr -mx-1 flex min-w-0 flex-1 items-center gap-2 rounded-[4px] px-1 py-0.5 text-left transition-colors hover:bg-[var(--ws-hover,var(--color-hover))] outline-none focus-visible:outline-2 focus-visible:outline-accent"
				>
					{label}
				</CollapsibleTrigger>
			) : (
				label
			)}
			{right && <div className="flex shrink-0 items-center gap-1.5">{right}</div>}
		</div>
	);
}

function SeeAllButton({
	section,
	expanded,
	hiddenCount,
	onToggle,
}: {
	section: CollapsibleSectionKey;
	expanded: boolean;
	hiddenCount: number;
	onToggle: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onToggle}
			data-highlights-see-all={section}
			className="mt-1 inline-flex items-center rounded-[4px] px-1 py-0.5 font-sans text-[12px] font-normal text-subtle transition-colors hover:text-ink outline-none focus-visible:outline-2 focus-visible:outline-accent"
		>
			{expanded ? "Show less" : `See all (${hiddenCount + MAX_PREVIEW_ROWS})`}
		</button>
	);
}

export function FloatingHighlightsCard({
	open,
	onClose,
	modeLabel,
	runState,
	contextUsage: propContextUsage,
	chatrooms: propChatrooms,
	onSelectChatroom: propOnSelectChatroom,
	subagentsTelemetry: propSubagentsTelemetry,
	herderRuns: propHerderRuns,
	councils: propCouncils,
	processes: propProcesses,
	changedFiles,
	onSelectChangedFile,
	onSelectDescendant,
	onStopTask,
	mutationMeta,
	streamTarget,
	connected = true,
	className,
}: FloatingHighlightsCardProps) {
	const hudCtx = useHudTelemetry();
	const stream = useOptionalTargetAgentStream(open, streamTarget);
	const [collapsedSections, setCollapsedSections] = useState<Partial<Record<CollapsibleSectionKey, boolean>>>({});
	const [expandedLists, setExpandedLists] = useState<Partial<Record<CollapsibleSectionKey, boolean>>>({});
	const [localStopping, setLocalStopping] = useState<ReadonlySet<string>>(() => new Set());

	const isStoppingTarget = (target: StopTaskTarget): boolean => {
		const key = stopTaskTargetKey(target);
		return Boolean(mutationMeta?.stoppingTasks.has(key)) || localStopping.has(key);
	};

	const handleStopTaskClick = (target: StopTaskTarget) => {
		if (!onStopTask) return;
		const key = stopTaskTargetKey(target);
		if (mutationMeta?.stoppingTasks.has(key) || localStopping.has(key)) return;
		setLocalStopping((prev) => {
			if (prev.has(key)) return prev;
			const next = new Set(prev);
			next.add(key);
			return next;
		});
		void Promise.resolve(onStopTask(target)).finally(() => {
			setLocalStopping((prev) => {
				if (!prev.has(key)) return prev;
				const next = new Set(prev);
				next.delete(key);
				return next;
			});
		});
	};

	if (!open) return null;

	const setSectionOpen = (key: CollapsibleSectionKey, isOpen: boolean) => {
		setCollapsedSections((cur) => ({ ...cur, [key]: !isOpen }));
	};

	const toggleExpandedList = (key: CollapsibleSectionKey) => {
		setExpandedLists((cur) => ({ ...cur, [key]: !cur[key] }));
	};

	const contextUsage = stream?.contextUsage ?? propContextUsage;
	const subagentsTelemetry = stream?.subagentsTelemetry ?? propSubagentsTelemetry;
	const herderRuns = stream && Object.keys(stream.herderRuns).length > 0 ? stream.herderRuns : propHerderRuns;
	const councils = stream?.councils ?? propCouncils;
	const processes = stream?.hasProcesses ? stream.processes : propProcesses;

	const cleanModeLabel = modeLabel?.trim() ? sanitize(modeLabel.trim()) : "";
	const cleanRunState = runState?.trim() ? sanitize(runState.trim()) : "";
	const hasOverview = Boolean(cleanModeLabel || cleanRunState || contextUsage);

	const chatroomsList = propChatrooms ?? stream?.telemetry?.chatrooms ?? hudCtx?.chatrooms ?? hudCtx?.telemetry?.chatrooms ?? [];
	const onSelectChatroom = propOnSelectChatroom ?? hudCtx?.onSelectChatroom;
	const hasChatrooms = chatroomsList.length > 0;

	const parsedSubagents = parseSubagentTree(subagentsTelemetry);
	const hasSubagents = parsedSubagents.nodes.length > 0 || (parsedSubagents.summaryCount ?? 0) > 0;
	const subagentCount = parsedSubagents.nodes.length > 0 ? parsedSubagents.nodes.length : (parsedSubagents.summaryCount ?? 0);

	const parsedHerderRuns = parseHerderRuns(herderRuns);
	const parsedCouncils = parseCouncils(councils);
	const hasCouncils = parsedCouncils.length > 0;

	const processList = processes ?? [];
	const taskCount = parsedHerderRuns.length + processList.length;
	const hasTasks = taskCount > 0;

	const filesList = changedFiles ?? [];
	const hasChanges = filesList.length > 0;

	if (!hasOverview && !hasChatrooms && !hasSubagents && !hasCouncils && !hasTasks && !hasChanges) return null;

	const firstSection = hasOverview
		? "overview"
		: hasChatrooms
			? "chatrooms"
			: hasSubagents
				? "subagents"
				: hasCouncils
					? "councils"
					: hasTasks
						? "tasks"
						: "changes";

	const closeButton = (
		<button
			type="button"
			onClick={onClose}
			aria-label="Close highlights"
			data-highlights-close=""
			{...tip("Hide highlights")}
			className="flex size-5 items-center justify-center rounded-[4px] text-subtle transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
		>
			<CloseGlyph />
		</button>
	);

	const runStateInfo = cleanRunState ? formatRunState(cleanRunState) : undefined;
	const contextPct = contextUsage ? Math.max(0, Math.min(100, Math.round(contextUsage.percent))) : undefined;
	const contextTip = contextUsage
		? `Context ${formatContextWindow(contextUsage.tokens) ?? String(contextUsage.tokens)} / ${formatContextWindow(contextUsage.contextWindow) ?? String(contextUsage.contextWindow)} (${contextPct}%)`
		: undefined;

	const totalInsertions = filesList.reduce(
		(acc, f) => acc + (typeof f.insertions === "number" && Number.isFinite(f.insertions) && f.insertions > 0 ? f.insertions : 0),
		0,
	);
	const totalDeletions = filesList.reduce(
		(acc, f) => acc + (typeof f.deletions === "number" && Number.isFinite(f.deletions) && f.deletions > 0 ? f.deletions : 0),
		0,
	);

	const visibleChatrooms = expandedLists.chatrooms ? chatroomsList : chatroomsList.slice(0, MAX_PREVIEW_ROWS);
	const visibleSubagents = expandedLists.subagents ? parsedSubagents.nodes : parsedSubagents.nodes.slice(0, MAX_PREVIEW_ROWS);
	const visibleFiles = expandedLists.changes ? filesList : filesList.slice(0, MAX_PREVIEW_ROWS);

	// Cap combined Tasks rows (Herder runs + background processes) cleanly at MAX_PREVIEW_ROWS unless expanded.
	const taskLimit = expandedLists.tasks ? Number.POSITIVE_INFINITY : MAX_PREVIEW_ROWS;
	const visibleHerderRuns = parsedHerderRuns.slice(0, taskLimit);
	const remainingTaskSlots = Math.max(0, taskLimit - visibleHerderRuns.length);
	const visibleProcesses = processList.slice(0, remainingTaskSlots);

	return (
		<aside
			aria-label="Highlights"
			data-floating-highlights=""
			className={cx(
				"w-[224px] lg:w-[248px] divide-y divide-line overflow-hidden rounded-[6px] border border-menu-line bg-float text-[12px] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))] select-none",
				className,
			)}
		>
			{hasOverview && (
				<section className="px-3.5 py-2.5" data-highlights-section="overview">
					<SectionHeader title="Overview" right={firstSection === "overview" ? closeButton : undefined} />
					<div className="mt-2 space-y-1">
						{cleanModeLabel && (
							<div className="flex items-center justify-between gap-2 py-0.5">
								<span className="inline-flex min-w-0 items-center gap-2.5 font-reading text-[13px] leading-[1.35] text-ink">
									<ModeGlyph />
									<span className="truncate" data-highlights-mode="">
										{cleanModeLabel}
									</span>
								</span>
								<span className="shrink-0 font-sans text-[11px] text-subtle">Mode</span>
							</div>
						)}
						{runStateInfo && (
							<div className="flex items-center justify-between gap-2 py-0.5">
								<span
									className="inline-flex min-w-0 items-center gap-2.5 font-reading text-[13px] leading-[1.35] text-ink"
									data-highlights-run-state={cleanRunState}
								>
									<span className="flex size-[14px] shrink-0 items-center justify-center" aria-hidden="true">
										<span className={cx("size-[6.5px] rounded-full", runStateInfo.dotClass)} />
									</span>
									<span className="truncate">{runStateInfo.label}</span>
								</span>
								<span className="shrink-0 font-sans text-[11px] text-subtle">Status</span>
							</div>
						)}
						{contextUsage && contextPct !== undefined && (
							<div className="flex items-center justify-between gap-2 py-0.5" {...tip(contextTip)} data-highlights-context="">
								<span className="inline-flex min-w-0 items-center gap-2.5 font-reading text-[13px] leading-[1.35] text-ink">
									<ContextRing percent={contextPct} />
									<span className="truncate">Context</span>
								</span>
								<span className="shrink-0 font-sans text-[12px] font-medium text-muted tnum">{contextPct}%</span>
							</div>
						)}
					</div>
				</section>
			)}

			{hasChatrooms && (
				<section className="px-3.5 py-2.5" data-highlights-section="chatrooms">
					<Collapsible open={!collapsedSections.chatrooms} onOpenChange={(isOpen) => setSectionOpen("chatrooms", isOpen)}>
						<SectionHeader
							title="Chatrooms"
							count={chatroomsList.length}
							collapsible
							toggleKey="chatrooms"
							right={firstSection === "chatrooms" ? closeButton : undefined}
						/>
						<CollapsiblePanel className="my-0 py-0">
							<div className="mt-2 space-y-1">
								{visibleChatrooms.map((room) => {
									const cleanRoom = sanitize(room.room.replace(/^#/, ""));
									const cleanSender = room.lastSender ? sanitize(room.lastSender.replace(/^@/, "")) : "";
									const cleanPreview = room.lastPreview ? sanitize(room.lastPreview) : "";
									const hasRichDetails = room.unread > 0 || Boolean(cleanPreview);
									const relTime = fmtRelativeTime(room.lastAt);
									if (hasRichDetails) {
										return (
											<button
												key={room.room}
												type="button"
												onClick={() => onSelectChatroom?.(room.room)}
												data-highlights-chatroom={room.room}
												className="-mx-1.5 block w-[calc(100%+12px)] rounded-[5px] px-2 py-1.5 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
											>
												<div className="flex items-center justify-between gap-1.5">
													<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
														<span className="relative flex size-2 shrink-0 items-center justify-center" aria-hidden="true">
															{room.unread > 0 && (
																<span className="hud-sonar-ring absolute inline-flex size-full rounded-full bg-blue-glyph" />
															)}
															<span className="relative inline-flex size-1.5 rounded-full bg-blue-glyph" />
														</span>
														<span className="truncate">#{cleanRoom}</span>
													</span>
													{room.unread > 0 && (
														<span
															data-chatroom-unread={room.unread}
															className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px font-sans text-[10.5px] font-medium text-blue tnum"
														>
															{room.unread} new
														</span>
													)}
												</div>
												{cleanPreview && (
													<p className="mt-0.5 truncate pl-4 font-reading text-[11.5px] text-muted" data-chatroom-preview="">
														{cleanSender && <span className="font-mono text-[11px] text-ink">@{cleanSender}</span>}
														{cleanSender ? ": " : ""}
														{cleanPreview}
													</p>
												)}
												<div className="mt-0.5 flex items-center justify-between gap-2 pl-4 font-sans text-[10.5px] text-subtle tnum">
													<span>
														{room.peerCount} {room.peerCount === 1 ? "agent" : "agents"}
														{room.isRep ? ", rep: you" : ""}
													</span>
													{relTime && <span>{relTime}</span>}
												</div>
											</button>
										);
									}
									return (
										<button
											key={room.room}
											type="button"
											onClick={() => onSelectChatroom?.(room.room)}
											data-highlights-chatroom={room.room}
											className="-mx-1.5 flex w-[calc(100%+12px)] items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
										>
											<span className="inline-flex min-w-0 items-center gap-2.5 font-reading text-[13px] leading-[1.35] text-ink">
												<ChatroomGlyph />
												<span className="truncate">#{cleanRoom}</span>
											</span>
											<span className="shrink-0 font-sans text-[11px] text-subtle tnum">
												{room.peerCount} {room.peerCount === 1 ? "peer" : "peers"}
											</span>
										</button>
									);
								})}
								{chatroomsList.length > MAX_PREVIEW_ROWS && (
									<SeeAllButton
										section="chatrooms"
										expanded={Boolean(expandedLists.chatrooms)}
										hiddenCount={chatroomsList.length - MAX_PREVIEW_ROWS}
										onToggle={() => toggleExpandedList("chatrooms")}
									/>
								)}
							</div>
						</CollapsiblePanel>
					</Collapsible>
				</section>
			)}

			{hasSubagents && (
				<section className="px-3.5 py-2.5" data-highlights-section="subagents">
					<Collapsible open={!collapsedSections.subagents} onOpenChange={(isOpen) => setSectionOpen("subagents", isOpen)}>
						<SectionHeader
							title="Subagents"
							count={subagentCount}
							collapsible
							toggleKey="subagents"
							right={firstSection === "subagents" ? closeButton : undefined}
						/>
						<CollapsiblePanel className="my-0 py-0">
							<div className="mt-2">
								{parsedSubagents.nodes.length > 0 ? (
									<>
										<ul className="-mx-1.5 space-y-0.5">
											{visibleSubagents.map((node) => (
												<li key={node.subagentId} data-highlights-subagent={node.subagentId} data-subagent-depth={node.depth}>
													<button
														type="button"
														onClick={() => onSelectDescendant?.({ kind: "subagent", node })}
														style={node.depth > 0 ? { paddingLeft: 8 + Math.min(node.depth, 4) * 10 } : undefined}
														className="flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
													>
														<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
															<SubagentGlyph />
															<span className={cx("size-[5.5px] shrink-0 rounded-full", statusDotTone(node.status))} aria-hidden="true" />
															<span className="truncate">{node.label}</span>
														</span>
														<span className={cx("shrink-0 font-sans text-[11px]", statusTextTone(node.status))}>{node.status}</span>
													</button>
												</li>
											))}
										</ul>
										{parsedSubagents.nodes.length > MAX_PREVIEW_ROWS && (
											<SeeAllButton
												section="subagents"
												expanded={Boolean(expandedLists.subagents)}
												hiddenCount={parsedSubagents.nodes.length - MAX_PREVIEW_ROWS}
												onToggle={() => toggleExpandedList("subagents")}
											/>
										)}
									</>
								) : (
									<div className="flex items-center justify-between gap-2 py-0.5">
										<span className="inline-flex items-center gap-2.5 font-reading text-[13px] text-ink">
											<SubagentGlyph />
											<span>Active</span>
										</span>
										<span className="font-sans text-[12px] font-medium text-muted tnum">{subagentCount}</span>
									</div>
								)}
							</div>
						</CollapsiblePanel>
					</Collapsible>
				</section>
			)}

			{hasCouncils && (
				<section className="px-3.5 py-2.5" data-highlights-section="councils">
					<Collapsible open={!collapsedSections.councils} onOpenChange={(isOpen) => setSectionOpen("councils", isOpen)}>
						<SectionHeader
							title="Council"
							count={parsedCouncils.length}
							collapsible
							toggleKey="councils"
							right={firstSection === "councils" ? closeButton : undefined}
						/>
						<CollapsiblePanel className="my-0 py-0">
							<ul className="-mx-1.5 mt-2 space-y-1">
								{parsedCouncils.map((council) => (
									<li key={council.councilId} className="space-y-0.5" data-highlights-council={council.councilId}>
										<div className="flex items-center gap-1">
											<button
												type="button"
												onClick={() => onSelectDescendant?.({ kind: "council", council })}
												className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
											>
												<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
													<CouncilGlyph />
													<span className={cx("size-[5.5px] shrink-0 rounded-full", statusDotTone(council.status))} aria-hidden="true" />
													<span className="truncate">{council.title}</span>
												</span>
												<span className={cx("shrink-0 font-sans text-[11px]", statusTextTone(council.status))}>{council.status}</span>
											</button>
											{council.running && onStopTask && (() => {
												const target: StopTaskTarget = { kind: "council", councilId: council.councilId };
												const stopping = isStoppingTarget(target);
												return (
													<button
														type="button"
														disabled={!connected || stopping}
														aria-busy={stopping || undefined}
														onClick={() => handleStopTaskClick(target)}
														aria-label={stopping ? `Stopping council ${council.title}` : `Stop council ${council.title}`}
														data-highlights-stop-council={council.councilId}
														data-stop-task="council"
														data-stop-task-pending={stopping ? "true" : undefined}
														{...tip(stopping ? "Stopping Council deliberation…" : "Stop Council deliberation")}
														className="flex size-5 shrink-0 items-center justify-center rounded-[4px] text-subtle hover:bg-red/10 hover:text-red disabled:opacity-45"
													>
														{stopping ? <WorkingRing size={10} /> : <StopMiniGlyph />}
													</button>
												);
											})()}
										</div>
										{council.advisors.length > 0 && (
											<ul className="space-y-0.5 pl-4">
												{council.advisors.map((advisor) => (
													<li key={advisor.advisorId} data-highlights-council-advisor={advisor.advisorId}>
														<button
															type="button"
															onClick={() => onSelectDescendant?.({ kind: "council_advisor", council, advisor })}
															className="flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-0.5 text-left transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))]"
														>
															<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[12px] text-muted hover:text-ink">
																<span className={cx("size-[4.5px] shrink-0 rounded-full", statusDotTone(advisor.status))} aria-hidden="true" />
																<span className="truncate">{advisor.label}</span>
															</span>
															<span className={cx("shrink-0 font-sans text-[10.5px]", statusTextTone(advisor.status))}>{advisor.status}</span>
														</button>
													</li>
												))}
											</ul>
										)}
									</li>
								))}
							</ul>
						</CollapsiblePanel>
					</Collapsible>
				</section>
			)}

			{hasTasks && (
				<section className="px-3.5 py-2.5" data-highlights-section="tasks">
					<Collapsible open={!collapsedSections.tasks} onOpenChange={(isOpen) => setSectionOpen("tasks", isOpen)}>
						<SectionHeader
							title="Tasks"
							count={taskCount}
							collapsible
							toggleKey="tasks"
							right={firstSection === "tasks" ? closeButton : undefined}
						/>
						<CollapsiblePanel className="my-0 py-0">
							<div className="mt-2">
								<ul className="-mx-1.5 space-y-0.5">
									{visibleHerderRuns.map((run) => {
										const trailing =
											run.completedSteps !== undefined && run.totalSteps !== undefined
												? `${run.completedSteps}/${run.totalSteps}`
												: run.status;
										return (
											<li key={run.runId} className="space-y-0.5" data-highlights-herder={run.runId}>
												<div className="flex items-center gap-1">
													<button
														type="button"
														onClick={() => onSelectDescendant?.({ kind: "herder_run", run })}
														className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
													>
														<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
															<WorkflowRunGlyph />
															<span className={cx("size-[5.5px] shrink-0 rounded-full", statusDotTone(run.status))} aria-hidden="true" />
															<span className="truncate">{run.title}</span>
														</span>
														<span className={cx("shrink-0 font-sans text-[11px] tnum", statusTextTone(run.status))}>{trailing}</span>
													</button>
													{run.running && onStopTask && (() => {
														const target: StopTaskTarget = run.launchActive
															? { kind: "herder_launch", runId: run.runId }
															: { kind: "herder_run", runId: run.runId };
														const stopping = isStoppingTarget(target);
														return (
															<button
																type="button"
																disabled={!connected || stopping}
																aria-busy={stopping || undefined}
																onClick={() => handleStopTaskClick(target)}
																aria-label={
																	stopping
																		? `Stopping ${run.title}`
																		: run.launchActive
																			? `Stop Herder launch ${run.title}`
																			: `Abort Herder run ${run.title}`
																}
																data-highlights-stop-herder={run.runId}
																data-stop-task={run.launchActive ? "herder_launch" : "herder_run"}
																data-stop-task-pending={stopping ? "true" : undefined}
																{...tip(
																	stopping
																		? "Stopping…"
																		: run.launchActive
																			? "Stop Herder Launch"
																			: "Abort Herder Run",
																)}
																className="flex size-5 shrink-0 items-center justify-center rounded-[4px] text-subtle hover:bg-red/10 hover:text-red disabled:opacity-45"
															>
																{stopping ? <WorkingRing size={10} /> : <StopMiniGlyph />}
															</button>
														);
													})()}
												</div>
												{run.steps.length > 0 && (
													<ul className="space-y-0.5 pl-4">
														{run.steps.map((step) => (
															<li key={step.stepId} data-highlights-herder-step={step.stepId}>
																<button
																	type="button"
																	onClick={() => onSelectDescendant?.({ kind: "herder_step", run, step })}
																	className="flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-0.5 text-left transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))]"
																>
																	<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[12px] text-muted hover:text-ink">
																		<span className={cx("size-[4.5px] shrink-0 rounded-full", statusDotTone(step.status))} aria-hidden="true" />
																		<span className="truncate">{step.label}</span>
																	</span>
																	<span className={cx("shrink-0 font-sans text-[10.5px]", statusTextTone(step.status))}>{step.status}</span>
																</button>
															</li>
														))}
													</ul>
												)}
											</li>
										);
									})}
									{visibleProcesses.map((proc, index) => {
										const id = strOf(proc, "id", "name") || `proc-${index}`;
										const label = strOf(proc, "name", "command", "label") || id;
										const status = strOf(proc, "status", "state") || "running";
										return (
											<li
												key={id}
												className="flex items-center justify-between gap-2 rounded-[5px] px-2 py-1"
												data-highlights-process={id}
											>
												<span className="inline-flex min-w-0 items-center gap-2.5 font-reading text-[13px] leading-[1.35] text-ink">
													<TerminalPromptGlyph />
													<span className="truncate">{label}</span>
												</span>
												<span className={cx("shrink-0 font-sans text-[11px]", statusTextTone(status))}>{status}</span>
											</li>
										);
									})}
								</ul>
								{taskCount > MAX_PREVIEW_ROWS && (
									<SeeAllButton
										section="tasks"
										expanded={Boolean(expandedLists.tasks)}
										hiddenCount={taskCount - MAX_PREVIEW_ROWS}
										onToggle={() => toggleExpandedList("tasks")}
									/>
								)}
							</div>
						</CollapsiblePanel>
					</Collapsible>
				</section>
			)}

			{hasChanges && (
				<section className="px-3.5 py-2.5" data-highlights-section="changes">
					<Collapsible open={!collapsedSections.changes} onOpenChange={(isOpen) => setSectionOpen("changes", isOpen)}>
						<SectionHeader
							title="Changes"
							count={filesList.length}
							collapsible
							toggleKey="changes"
							right={
								<>
									{(totalInsertions > 0 || totalDeletions > 0) && (
										<DiffStatBadges insertions={totalInsertions} deletions={totalDeletions} />
									)}
									{firstSection === "changes" && closeButton}
								</>
							}
						/>
						<CollapsiblePanel className="my-0 py-0">
							<div className="mt-2">
								<div className="-mx-1.5 space-y-0.5">
									{visibleFiles.map((file) => {
										const cleanPath = sanitize(file.path);
										const base = basenameOf(file.path);
										return (
											<button
												key={file.path}
												type="button"
												onClick={() => onSelectChangedFile?.(file.path)}
												data-highlights-file={file.path}
												{...tip(cleanPath)}
												className="flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
											>
												<span className="inline-flex min-w-0 items-center gap-2.5 font-reading text-[13px] leading-[1.35] text-ink">
													<FileDiffGlyph />
													<span className="truncate">{base}</span>
												</span>
												<DiffStatBadges insertions={file.insertions} deletions={file.deletions} />
											</button>
										);
									})}
								</div>
								{filesList.length > MAX_PREVIEW_ROWS && (
									<SeeAllButton
										section="changes"
										expanded={Boolean(expandedLists.changes)}
										hiddenCount={filesList.length - MAX_PREVIEW_ROWS}
										onToggle={() => toggleExpandedList("changes")}
									/>
								)}
							</div>
						</CollapsiblePanel>
					</Collapsible>
				</section>
			)}
		</aside>
	);
}
