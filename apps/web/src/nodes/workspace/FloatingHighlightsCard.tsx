/**
 * Floating right Session Inspector card for `agent-mode` (`docs/specs/DESIGN_SYSTEM.md`).
 *
 * Compact top-right frosted floating panel (`w-[256px] surface-inspector`, auto-height capped to transcript viewport):
 * - Zero duplicated session Overview (`Mode / Status / Context` live once in top strip & composer ring).
 * - Operational sections only when populated: Chatrooms, Subagents, Council, Tasks (Herder runs + processes), Changes.
 * - Serene compact empty state when explicitly opened with nothing active.
 * - Strict 5-step type scale (`11 / 12 / 13px`), single 1px border (`--color-menu-line`), and ambient `--shadow-float`.
 */

import { FileDiff, GitFork, Hash, ListChecks, MessageSquare, Square, Terminal, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { KubaiInspectorEmptyHero } from "../../components/KubaiIcons";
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
import { WorkingRing } from "./status";
import { parseSwarmBoard, summarizeSwarmBoard, type WorkspaceSwarmCardStatus } from "./swarm-board";

const MAX_PREVIEW_ROWS = 4;

type CollapsibleSectionKey = "swarm" | "chatrooms" | "subagents" | "councils" | "tasks" | "changes";

export interface FloatingHighlightsChangedFile {
	path: string;
	insertions?: number;
	deletions?: number;
}

export interface FloatingHighlightsCardProps {
	open: boolean;
	onClose: () => void;
	/** @deprecated Mode now lives exclusively in ComposerDock (retained optional for caller compatibility). */
	modeLabel?: string;
	/** @deprecated Status now lives exclusively in the top chrome strip (retained optional for caller compatibility). */
	runState?: AgentRunState | string;
	/** @deprecated Context usage now lives exclusively in ComposerDock's context ring (retained optional for caller compatibility). */
	contextUsage?: HarnessContextUsage;
	/** Active relay chatrooms rendered above Subagents and Changes. */
	chatrooms?: readonly AgentChatroomSummary[];
	onSelectChatroom?: (room: string) => void;
	/** Latest Swarm Board snapshot (from `AgentThreadState.swarmBoard` or live `AgentStreamStore`). */
	swarmBoard?: Record<string, unknown>;
	/** True when Swarm mode is active on the session (shows the section even before cards are created). */
	swarmActive?: boolean;
	/** Dispatches `/swarm board clear` to remove settled (`done` / `failed` / `dropped`) cards. */
	onClearSwarmSettled?: () => void;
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

function swarmCardDotTone(status: WorkspaceSwarmCardStatus): string {
	switch (status) {
		case "blocked":
			return "bg-yellow-glyph";
		case "doing":
			return "bg-blue-glyph";
		case "failed":
			return "bg-red-glyph";
		case "done":
			return "bg-green-glyph";
		case "dropped":
			return "bg-subtle/60";
		default:
			return "bg-subtle";
	}
}

function swarmCardTextTone(status: WorkspaceSwarmCardStatus): string {
	switch (status) {
		case "blocked":
			return "text-yellow";
		case "doing":
			return "text-blue";
		case "failed":
			return "text-red";
		case "done":
			return "text-green";
		default:
			return "text-subtle";
	}
}

function CloseGlyph() {
	return <X size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0" aria-hidden="true" />;
}

function FileDiffGlyph() {
	return <FileDiff size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-muted" aria-hidden="true" />;
}

function TerminalPromptGlyph() {
	return <Terminal size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-subtle" aria-hidden="true" />;
}

function WorkflowRunGlyph() {
	return <ListChecks size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-muted" aria-hidden="true" />;
}

function SubagentGlyph() {
	return <GitFork size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-muted" aria-hidden="true" />;
}

function CouncilGlyph() {
	return <MessageSquare size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-muted" aria-hidden="true" />;
}

function ChatroomGlyph() {
	return <Hash size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-muted" aria-hidden="true" />;
}

function StopMiniGlyph() {
	return <Square size={9} fill="currentColor" stroke="none" className="shrink-0" aria-hidden="true" />;
}

function DiffStatBadges({ insertions, deletions }: { insertions: number | undefined; deletions: number | undefined }) {
	const hasIns = typeof insertions === "number" && Number.isFinite(insertions) && insertions > 0;
	const hasDel = typeof deletions === "number" && Number.isFinite(deletions) && deletions > 0;
	if (!hasIns && !hasDel) return null;
	return (
		<span className="shrink-0 font-sans text-[11px] font-medium tnum">
			{hasIns && <span className="text-green">+{insertions}</span>}
			{hasIns && hasDel ? " " : null}
			{hasDel && <span className="text-red">-{deletions}</span>}
		</span>
	);
}

function CountPill({ count }: { count: number }) {
	return (
		<span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--ws-hover,var(--color-hover))] px-1.5 font-sans text-[11px] font-medium text-subtle tnum">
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
					className="group/hdr -mx-1 flex min-w-0 flex-1 items-center gap-2 rounded-[6px] px-1 py-0.5 text-left transition-colors hover:bg-[var(--ws-hover,var(--color-hover))] outline-none focus-visible:outline-2 focus-visible:outline-accent"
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
			className="mt-1 inline-flex items-center rounded-[6px] px-1 py-0.5 font-sans text-[12px] font-normal text-subtle transition-colors hover:text-ink outline-none focus-visible:outline-2 focus-visible:outline-accent"
		>
			{expanded ? "Show less" : `See all (${hiddenCount + MAX_PREVIEW_ROWS})`}
		</button>
	);
}

export function FloatingHighlightsCard({
	open,
	onClose,
	chatrooms: propChatrooms,
	onSelectChatroom: propOnSelectChatroom,
	swarmBoard: propSwarmBoard,
	swarmActive = false,
	onClearSwarmSettled,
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

	const rawSwarmBoard = stream?.swarmBoard ?? propSwarmBoard;
	const parsedSwarm = parseSwarmBoard(rawSwarmBoard);
	const swarmSummary = summarizeSwarmBoard(parsedSwarm);
	const hasSwarm = swarmActive || parsedSwarm.cards.length > 0;

	const subagentsTelemetry = stream?.subagentsTelemetry ?? propSubagentsTelemetry;
	const herderRuns = stream && Object.keys(stream.herderRuns).length > 0 ? stream.herderRuns : propHerderRuns;
	const councils = stream?.councils ?? propCouncils;
	const processes = stream?.hasProcesses ? stream.processes : propProcesses;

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
	const hasAnySection = hasSwarm || hasChatrooms || hasSubagents || hasCouncils || hasTasks || hasChanges;

	const totalInsertions = filesList.reduce(
		(acc, f) => acc + (typeof f.insertions === "number" && Number.isFinite(f.insertions) && f.insertions > 0 ? f.insertions : 0),
		0,
	);
	const totalDeletions = filesList.reduce(
		(acc, f) => acc + (typeof f.deletions === "number" && Number.isFinite(f.deletions) && f.deletions > 0 ? f.deletions : 0),
		0,
	);

	const visibleSwarmCards = expandedLists.swarm ? parsedSwarm.cards : parsedSwarm.cards.slice(0, MAX_PREVIEW_ROWS);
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
			aria-label="Session inspector"
			data-floating-highlights=""
			data-inspector-floating=""
			className={cx(
				"pointer-events-auto absolute top-3 right-3 z-20 flex max-h-[calc(100%-24px)] w-[256px] flex-col overflow-hidden surface-inspector text-[12px] text-ink select-none",
				className,
			)}
		>
			<div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line px-3.5">
				<span className="font-sans text-[12px] font-medium tracking-[-0.005em] text-muted">Inspector</span>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close inspector"
					data-highlights-close=""
					{...tip("Hide inspector")}
					className="flex size-6 items-center justify-center rounded-[6px] text-subtle transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
				>
					<CloseGlyph />
				</button>
			</div>

			<div className="min-h-0 flex-1 divide-y divide-line overflow-y-auto">
				{!hasAnySection && (
					<div className="flex flex-col items-start px-3.5 py-5" data-highlights-empty="">
						<KubaiInspectorEmptyHero size={32} className="mb-2.5" />
						<p className="font-sans text-[12px] font-medium text-muted">Nothing active</p>
						<p className="mt-1 font-sans text-[11px] leading-[1.45] text-subtle">
							Changed files, swarm board, subagents, tasks, and chatrooms appear here while this session works.
						</p>
					</div>
				)}

				{hasSwarm && (
					<section className="px-3.5 py-3" data-highlights-section="swarm">
						<Collapsible open={!collapsedSections.swarm} onOpenChange={(isOpen) => setSectionOpen("swarm", isOpen)}>
							<SectionHeader
								title="Swarm Board"
								count={swarmSummary.total > 0 ? swarmSummary.total : undefined}
								collapsible
								toggleKey="swarm"
								right={
									swarmSummary.settled > 0 && onClearSwarmSettled ? (
										<button
											type="button"
											disabled={!connected}
											onClick={onClearSwarmSettled}
											data-highlights-clear-swarm=""
											{...tip("Clear settled Swarm cards (/swarm board clear)")}
											className="rounded-[4px] px-1.5 py-0.5 font-sans text-[11px] font-medium text-subtle transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink disabled:opacity-45 outline-none focus-visible:outline-2 focus-visible:outline-accent"
										>
											Clear
										</button>
									) : undefined
								}
							/>
							<CollapsiblePanel className="my-0 py-0">
								{parsedSwarm.cards.length > 0 ? (
									<div className="mt-2">
										<div
											className="mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-sans text-[11px] font-medium tnum"
											data-highlights-swarm-summary=""
										>
											{swarmSummary.blocked > 0 && <span className="text-yellow">{swarmSummary.blocked} blocked</span>}
											{swarmSummary.doing > 0 && <span className="text-blue">{swarmSummary.doing} doing</span>}
											{swarmSummary.todo > 0 && <span className="text-muted">{swarmSummary.todo} todo</span>}
											{swarmSummary.failed > 0 && <span className="text-red">{swarmSummary.failed} failed</span>}
											{swarmSummary.done > 0 && <span className="text-green">{swarmSummary.done} done</span>}
											{swarmSummary.dropped > 0 && <span className="text-subtle">{swarmSummary.dropped} dropped</span>}
										</div>
										<ul className="-mx-1.5 space-y-1">
											{visibleSwarmCards.map((card) => {
												const relTime = fmtRelativeTime(card.updatedAt);
												const tooltipParts = [card.title, `[${card.status}]`];
												if (card.agent) tooltipParts.push(`@${card.agent}`);
												if (card.note) tooltipParts.push(card.note);
												return (
													<li
														key={card.id}
														data-highlights-swarm-card={card.id}
														data-swarm-card-status={card.status}
														{...tip(tooltipParts.join(" — "))}
														className={cx(
															"rounded-[6px] px-2 py-1.5",
															card.status === "blocked" && "bg-yellow-soft/45",
														)}
													>
														<div className="flex items-start justify-between gap-2">
															<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
																<span
																	className={cx("size-1.5 shrink-0 rounded-full", swarmCardDotTone(card.status))}
																	aria-hidden="true"
																/>
																<span
																	className={cx(
																		"truncate",
																		(card.status === "done" || card.status === "dropped") && "text-muted",
																		card.status === "dropped" && "line-through",
																	)}
																>
																	{card.title}
																</span>
															</span>
															<span className={cx("shrink-0 font-sans text-[11px] font-medium", swarmCardTextTone(card.status))}>
																{card.status}
															</span>
														</div>
														{(card.agent || card.note) && (
															<div className="mt-0.5 space-y-0.5 pl-3.5">
																{card.agent && (
																	<div className="flex items-center justify-between gap-2 font-sans text-[11px] text-subtle">
																		<span className="truncate font-mono text-[11px] text-muted">@{card.agent}</span>
																		{relTime && <span className="shrink-0 tnum">{relTime}</span>}
																	</div>
																)}
																{card.note && (
																	<p className="line-clamp-2 font-reading text-[12px] leading-[1.35] text-muted" data-swarm-card-note="">
																		{card.note}
																	</p>
																)}
															</div>
														)}
													</li>
												);
											})}
										</ul>
										{parsedSwarm.cards.length > MAX_PREVIEW_ROWS && (
											<SeeAllButton
												section="swarm"
												expanded={Boolean(expandedLists.swarm)}
												hiddenCount={parsedSwarm.cards.length - MAX_PREVIEW_ROWS}
												onToggle={() => toggleExpandedList("swarm")}
											/>
										)}
									</div>
								) : (
									<p className="mt-2 font-sans text-[12px] leading-[1.4] text-subtle" data-highlights-swarm-empty="">
										Swarm mode active — no board cards yet.
									</p>
								)}
							</CollapsiblePanel>
						</Collapsible>
					</section>
				)}

				{hasChatrooms && (
					<section className="px-3.5 py-3" data-highlights-section="chatrooms">
						<Collapsible open={!collapsedSections.chatrooms} onOpenChange={(isOpen) => setSectionOpen("chatrooms", isOpen)}>
							<SectionHeader title="Chatrooms" count={chatroomsList.length} collapsible toggleKey="chatrooms" />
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
													className="-mx-1.5 block w-[calc(100%+12px)] rounded-[6px] px-2 py-1.5 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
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
																className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px font-sans text-[11px] font-medium text-blue tnum"
															>
																{room.unread} new
															</span>
														)}
													</div>
													{cleanPreview && (
														<p className="mt-0.5 truncate pl-4 font-reading text-[12px] text-muted" data-chatroom-preview="">
															{cleanSender && <span className="font-mono text-[11px] text-ink">@{cleanSender}</span>}
															{cleanSender ? ": " : ""}
															{cleanPreview}
														</p>
													)}
													<div className="mt-0.5 flex items-center justify-between gap-2 pl-4 font-sans text-[11px] text-subtle tnum">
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
												className="-mx-1.5 flex w-[calc(100%+12px)] items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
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
					<section className="px-3.5 py-3" data-highlights-section="subagents">
						<Collapsible open={!collapsedSections.subagents} onOpenChange={(isOpen) => setSectionOpen("subagents", isOpen)}>
							<SectionHeader title="Subagents" count={subagentCount} collapsible toggleKey="subagents" />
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
															className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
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
					<section className="px-3.5 py-3" data-highlights-section="councils">
						<Collapsible open={!collapsedSections.councils} onOpenChange={(isOpen) => setSectionOpen("councils", isOpen)}>
							<SectionHeader title="Council" count={parsedCouncils.length} collapsible toggleKey="councils" />
							<CollapsiblePanel className="my-0 py-0">
								<ul className="-mx-1.5 mt-2 space-y-1">
									{parsedCouncils.map((council) => (
										<li key={council.councilId} className="space-y-0.5" data-highlights-council={council.councilId}>
											<div className="flex items-center gap-1">
												<button
													type="button"
													onClick={() => onSelectDescendant?.({ kind: "council", council })}
													className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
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
																className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-0.5 text-left transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))]"
															>
																<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[12px] text-muted hover:text-ink">
																	<span className={cx("size-[4.5px] shrink-0 rounded-full", statusDotTone(advisor.status))} aria-hidden="true" />
																	<span className="truncate">{advisor.label}</span>
																</span>
																<span className={cx("shrink-0 font-sans text-[11px]", statusTextTone(advisor.status))}>{advisor.status}</span>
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
					<section className="px-3.5 py-3" data-highlights-section="tasks">
						<Collapsible open={!collapsedSections.tasks} onOpenChange={(isOpen) => setSectionOpen("tasks", isOpen)}>
							<SectionHeader title="Tasks" count={taskCount} collapsible toggleKey="tasks" />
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
															className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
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
																		className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-0.5 text-left transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))]"
																	>
																		<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[12px] text-muted hover:text-ink">
																			<span className={cx("size-[4.5px] shrink-0 rounded-full", statusDotTone(step.status))} aria-hidden="true" />
																			<span className="truncate">{step.label}</span>
																		</span>
																		<span className={cx("shrink-0 font-sans text-[11px]", statusTextTone(step.status))}>{step.status}</span>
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
													className="flex items-center justify-between gap-2 rounded-[6px] px-2 py-1"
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
					<section className="px-3.5 py-3" data-highlights-section="changes">
						<Collapsible open={!collapsedSections.changes} onOpenChange={(isOpen) => setSectionOpen("changes", isOpen)}>
							<SectionHeader
								title="Changes"
								count={filesList.length}
								collapsible
								toggleKey="changes"
								right={
									(totalInsertions > 0 || totalDeletions > 0) && (
										<DiffStatBadges insertions={totalInsertions} deletions={totalDeletions} />
									)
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
													className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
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
			</div>
		</aside>
	);
}
