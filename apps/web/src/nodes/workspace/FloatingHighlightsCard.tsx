/** Floating right Session Inspector card for `agent-mode` (`docs/specs/DESIGN_SYSTEM.md`). */

import { FileDiff, GitFork, Hash, ListChecks, MessageSquare, Square, Terminal, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { KubaiInspectorEmptyHero } from "../../components/KubaiIcons";
import { cx } from "../../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui-shadcn/collapsible";
import { tip } from "../chrome/Tooltips";
import { sanitize, type AgentRunState, type AgentStopTaskResult, type StopTaskTarget } from "../contract";
import { stopTaskTargetKey, type AgentMutationMeta } from "../optimistic-ledger";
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
	/** @deprecated Mode lives in ComposerDock. */
	modeLabel?: string;
	/** @deprecated Status lives in top chrome strip. */
	runState?: AgentRunState | string;
	/** @deprecated Context usage lives in ComposerDock. */
	contextUsage?: HarnessContextUsage;
	chatrooms?: readonly AgentChatroomSummary[];
	onSelectChatroom?: (room: string) => void;
	swarmBoard?: Record<string, unknown>;
	swarmActive?: boolean;
	onClearSwarmSettled?: () => void;
	subagentsTelemetry?: Record<string, unknown>;
	herderRuns?: Readonly<Record<string, Record<string, unknown>>>;
	councils?: Readonly<Record<string, Record<string, unknown>>>;
	processes?: readonly Record<string, unknown>[];
	changedFiles?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void;
	onSelectDescendant?: (selection: DescendantSelection) => void;
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	mutationMeta?: AgentMutationMeta;
	streamTarget?: AgentStreamTarget | null;
	connected?: boolean;
	className?: string;
}

const RED_SET = new Set(["failed", "error"]);
const GREEN_SET = new Set(["done", "completed", "ok", "passed"]);
const YELLOW_SET = new Set(["waiting", "waiting_input", "waiting_approval"]);
const BLUE_SET = new Set(["running", "working", "active"]);

const statusDotTone = (s: string) => {
	const l = s.toLowerCase();
	return RED_SET.has(l) ? "bg-red-glyph" : GREEN_SET.has(l) ? "bg-green-glyph" : YELLOW_SET.has(l) ? "bg-yellow-glyph" : BLUE_SET.has(l) ? "bg-blue-glyph" : "bg-subtle";
};
const statusTextTone = (s: string) => {
	const l = s.toLowerCase();
	return RED_SET.has(l) ? "text-red" : GREEN_SET.has(l) ? "text-green" : "text-subtle";
};

const SWARM_DOT_TONES: Record<WorkspaceSwarmCardStatus, string> = {
	blocked: "bg-yellow-glyph",
	doing: "bg-blue-glyph",
	failed: "bg-red-glyph",
	done: "bg-green-glyph",
	dropped: "bg-subtle/60",
	todo: "bg-subtle",
};
const SWARM_TEXT_TONES: Record<WorkspaceSwarmCardStatus, string> = {
	blocked: "text-yellow",
	doing: "text-blue",
	failed: "text-red",
	done: "text-green",
	dropped: "text-subtle",
	todo: "text-subtle",
};
const ICON_PROPS = { size: 14, strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };
const HIGHLIGHT_ROW_BTN =
	"flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent";
const SWARM_SUMMARY_COUNTS = [
	{ key: "blocked", tone: "text-yellow" },
	{ key: "doing", tone: "text-blue" },
	{ key: "todo", tone: "text-muted" },
	{ key: "failed", tone: "text-red" },
	{ key: "done", tone: "text-green" },
	{ key: "dropped", tone: "text-subtle" },
] as const;

function strOf(obj: Record<string, unknown>, ...keys: string[]): string {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "string" && v.trim()) return sanitize(v.trim());
	}
	return "";
}

function basenameOf(path: string): string {
	const clean = sanitize(path.trim());
	return clean.split(/[\\/]/).filter(Boolean).at(-1) ?? clean;
}

const posNum = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

function DiffStatBadges({ insertions, deletions }: { insertions: number | undefined; deletions: number | undefined }) {
	const ins = posNum(insertions);
	const del = posNum(deletions);
	if (!ins && !del) return null;
	return (
		<span className="shrink-0 font-sans text-[11px] font-medium tnum">
			{ins > 0 && <span className="text-green">+{ins}</span>}
			{ins > 0 && del > 0 ? " " : null}
			{del > 0 && <span className="text-red">-{del}</span>}
		</span>
	);
}

function HighlightsSection(props: {
	sectionKey: CollapsibleSectionKey;
	title: string;
	count?: number;
	open: boolean;
	onOpenChange: (isOpen: boolean) => void;
	right?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="px-3.5 py-3" data-highlights-section={props.sectionKey}>
			<Collapsible open={props.open} onOpenChange={props.onOpenChange}>
				<div className="flex items-center justify-between gap-2">
					<CollapsibleTrigger
						type="button"
						data-highlights-toggle={props.sectionKey}
						className="group/hdr -mx-1 flex min-w-0 flex-1 items-center gap-2 rounded-[6px] px-1 py-0.5 text-left transition-colors outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
					>
						<span className="inline-flex min-w-0 items-center gap-2">
							<h3 className="font-sans text-[12px] font-medium tracking-[-0.005em] text-subtle">{props.title}</h3>
							{typeof props.count === "number" && (
								<span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--ws-hover,var(--color-hover))] px-1.5 font-sans text-[11px] font-medium text-subtle tnum">
									{props.count}
								</span>
							)}
						</span>
					</CollapsibleTrigger>
					{props.right && <div className="flex shrink-0 items-center gap-1.5">{props.right}</div>}
				</div>
				<CollapsiblePanel className="my-0 py-0">{props.children}</CollapsiblePanel>
			</Collapsible>
		</section>
	);
}

function StopTaskMiniButton(props: {
	disabled: boolean;
	stopping: boolean;
	ariaLabel: string;
	tipLabel: string;
	stopTaskKind: StopTaskTarget["kind"];
	dataAttrName: string;
	dataAttrValue: string;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			disabled={props.disabled || props.stopping}
			aria-busy={props.stopping || undefined}
			onClick={props.onClick}
			aria-label={props.ariaLabel}
			{...{ [props.dataAttrName]: props.dataAttrValue }}
			data-stop-task={props.stopTaskKind}
			data-stop-task-pending={props.stopping ? "true" : undefined}
			{...tip(props.tipLabel)}
			className="flex size-5 shrink-0 items-center justify-center rounded-[4px] text-subtle hover:bg-red/10 hover:text-red disabled:opacity-45"
		>
			{props.stopping ? <WorkingRing size={10} /> : <Square size={9} fill="currentColor" stroke="none" className="shrink-0" aria-hidden="true" />}
		</button>
	);
}

function DescendantSubRows<T extends { label: string; status: string }>(props: {
	items: readonly T[];
	getKey: (item: T) => string;
	itemAttrName: string;
	onSelect: (item: T) => void;
}) {
	if (props.items.length === 0) return null;
	return (
		<ul className="space-y-0.5 pl-4">
			{props.items.map((item) => {
				const id = props.getKey(item);
				return (
					<li key={id} {...{ [props.itemAttrName]: id }}>
						<button
							type="button"
							onClick={() => props.onSelect(item)}
							className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-0.5 text-left transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))]"
						>
							<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[12px] text-muted hover:text-ink">
								<span className={cx("size-[4.5px] shrink-0 rounded-full", statusDotTone(item.status))} aria-hidden="true" />
								<span className="truncate">{item.label}</span>
							</span>
							<span className={cx("shrink-0 font-sans text-[11px]", statusTextTone(item.status))}>{item.status}</span>
						</button>
					</li>
				);
			})}
		</ul>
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

	const isStoppingTarget = (target: StopTaskTarget) => {
		const key = stopTaskTargetKey(target);
		return Boolean(mutationMeta?.stoppingTasks.has(key)) || localStopping.has(key);
	};

	const setStopping = (key: string, add: boolean) =>
		setLocalStopping((prev) => {
			if (prev.has(key) === add) return prev;
			const next = new Set(prev);
			if (add) next.add(key);
			else next.delete(key);
			return next;
		});

	const handleStopTaskClick = (target: StopTaskTarget) => {
		if (!onStopTask) return;
		const key = stopTaskTargetKey(target);
		if (mutationMeta?.stoppingTasks.has(key) || localStopping.has(key)) return;
		setStopping(key, true);
		void Promise.resolve(onStopTask(target)).finally(() => setStopping(key, false));
	};

	if (!open) return null;

	const setSectionOpen = (key: CollapsibleSectionKey, isOpen: boolean) => setCollapsedSections((cur) => ({ ...cur, [key]: !isOpen }));
	const renderSeeAll = (section: CollapsibleSectionKey, total: number) =>
		total > MAX_PREVIEW_ROWS ? (
			<button
				type="button"
				onClick={() => setExpandedLists((cur) => ({ ...cur, [section]: !cur[section] }))}
				data-highlights-see-all={section}
				className="mt-1 inline-flex items-center rounded-[6px] px-1 py-0.5 font-sans text-[12px] font-normal text-subtle transition-colors outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
			>
				{expandedLists[section] ? "Show less" : `See all (${total})`}
			</button>
		) : null;

	const parsedSwarm = parseSwarmBoard(stream?.swarmBoard ?? propSwarmBoard);
	const swarmSummary = summarizeSwarmBoard(parsedSwarm);
	const hasSwarm = swarmActive || parsedSwarm.cards.length > 0;

	const chatroomsList = propChatrooms ?? stream?.telemetry?.chatrooms ?? hudCtx?.chatrooms ?? hudCtx?.telemetry?.chatrooms ?? [];
	const onSelectChatroom = propOnSelectChatroom ?? hudCtx?.onSelectChatroom;
	const parsedSubagents = parseSubagentTree(stream?.subagentsTelemetry ?? propSubagentsTelemetry);
	const subagentCount = parsedSubagents.nodes.length > 0 ? parsedSubagents.nodes.length : (parsedSubagents.summaryCount ?? 0);
	const parsedHerderRuns = parseHerderRuns(stream && Object.keys(stream.herderRuns).length > 0 ? stream.herderRuns : propHerderRuns);
	const parsedCouncils = parseCouncils(stream?.councils ?? propCouncils);
	const processList = (stream?.hasProcesses ? stream.processes : propProcesses) ?? [];
	const taskCount = parsedHerderRuns.length + processList.length;
	const filesList = changedFiles ?? [];
	const hasAnySection = hasSwarm || chatroomsList.length > 0 || subagentCount > 0 || parsedCouncils.length > 0 || taskCount > 0 || filesList.length > 0;

	const totalInsertions = filesList.reduce((acc, f) => acc + posNum(f.insertions), 0);
	const totalDeletions = filesList.reduce((acc, f) => acc + posNum(f.deletions), 0);
	const cap = <T,>(sec: CollapsibleSectionKey, list: readonly T[]) => (expandedLists[sec] ? list : list.slice(0, MAX_PREVIEW_ROWS));
	const taskLimit = expandedLists.tasks ? Number.POSITIVE_INFINITY : MAX_PREVIEW_ROWS;
	const visibleHerderRuns = parsedHerderRuns.slice(0, taskLimit);
	const visibleProcesses = processList.slice(0, Math.max(0, taskLimit - visibleHerderRuns.length));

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
					<X size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0" aria-hidden="true" />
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
					<HighlightsSection
						sectionKey="swarm"
						title="Swarm Board"
						count={swarmSummary.total > 0 ? swarmSummary.total : undefined}
						open={!collapsedSections.swarm}
						onOpenChange={(o) => setSectionOpen("swarm", o)}
						right={
							swarmSummary.settled > 0 && onClearSwarmSettled ? (
								<button
									type="button"
									disabled={!connected}
									onClick={onClearSwarmSettled}
									data-highlights-clear-swarm=""
									{...tip("Clear settled Swarm cards (/swarm board clear)")}
									className="rounded-[4px] px-1.5 py-0.5 font-sans text-[11px] font-medium text-subtle transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-45"
								>
									Clear
								</button>
							) : undefined
						}
					>
						{parsedSwarm.cards.length > 0 ? (
							<div className="mt-2">
								<div className="mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-sans text-[11px] font-medium tnum" data-highlights-swarm-summary="">
									{SWARM_SUMMARY_COUNTS.map(({ key, tone }) =>
										swarmSummary[key] > 0 ? (
											<span key={key} className={tone}>
												{swarmSummary[key]} {key}
											</span>
										) : null,
									)}
								</div>
								<ul className="-mx-1.5 space-y-1">
									{cap("swarm", parsedSwarm.cards).map((card) => {
										const relTime = fmtRelativeTime(card.updatedAt);
										const tipText = [card.title, `[${card.status}]`, card.agent && `@${card.agent}`, card.note].filter(Boolean).join(" — ");
										return (
											<li
												key={card.id}
												data-highlights-swarm-card={card.id}
												data-swarm-card-status={card.status}
												{...tip(tipText)}
												className={cx("rounded-[6px] px-2 py-1.5", card.status === "blocked" && "bg-yellow-soft/45")}
											>
												<div className="flex items-start justify-between gap-2">
													<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
														<span className={cx("size-1.5 shrink-0 rounded-full", SWARM_DOT_TONES[card.status])} aria-hidden="true" />
														<span className={cx("truncate", (card.status === "done" || card.status === "dropped") && "text-muted", card.status === "dropped" && "line-through")}>
															{card.title}
														</span>
													</span>
													<span className={cx("shrink-0 font-sans text-[11px] font-medium", SWARM_TEXT_TONES[card.status])}>{card.status}</span>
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
								{renderSeeAll("swarm", parsedSwarm.cards.length)}
							</div>
						) : (
							<p className="mt-2 font-sans text-[12px] leading-[1.4] text-subtle" data-highlights-swarm-empty="">
								Swarm mode active — no board cards yet.
							</p>
						)}
					</HighlightsSection>
				)}

				{chatroomsList.length > 0 && (
					<HighlightsSection sectionKey="chatrooms" title="Chatrooms" count={chatroomsList.length} open={!collapsedSections.chatrooms} onOpenChange={(o) => setSectionOpen("chatrooms", o)}>
						<div className="mt-2 space-y-1">
							{cap("chatrooms", chatroomsList).map((room) => {
								const cleanRoom = sanitize(room.room.replace(/^#/, ""));
								const cleanSender = room.lastSender ? sanitize(room.lastSender.replace(/^@/, "")) : "";
								const cleanPreview = room.lastPreview ? sanitize(room.lastPreview) : "";
								const rich = room.unread > 0 || Boolean(cleanPreview);
								const relTime = fmtRelativeTime(room.lastAt);
								return (
									<button
										key={room.room}
										type="button"
										onClick={() => onSelectChatroom?.(room.room)}
										data-highlights-chatroom={room.room}
										className={cx(
											"-mx-1.5 w-[calc(100%+12px)] rounded-[6px] px-2 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent",
											rich ? "block py-1.5" : "flex items-center justify-between gap-2 py-1",
										)}
									>
										{rich ? (
											<>
												<div className="flex items-center justify-between gap-1.5">
													<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
														<span className="relative flex size-2 shrink-0 items-center justify-center" aria-hidden="true">
															{room.unread > 0 && <span className="hud-sonar-ring absolute inline-flex size-full rounded-full bg-blue-glyph" />}
															<span className="relative inline-flex size-1.5 rounded-full bg-blue-glyph" />
														</span>
														<span className="truncate">#{cleanRoom}</span>
													</span>
													{room.unread > 0 && (
														<span data-chatroom-unread={room.unread} className="shrink-0 rounded-full bg-blue-soft px-1.5 py-px font-sans text-[11px] font-medium text-blue tnum">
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
											</>
										) : (
											<>
												<span className="inline-flex min-w-0 items-center gap-2.5 font-reading text-[13px] leading-[1.35] text-ink">
													<Hash {...ICON_PROPS} className="shrink-0 text-muted" />
													<span className="truncate">#{cleanRoom}</span>
												</span>
												<span className="shrink-0 font-sans text-[11px] text-subtle tnum">
													{room.peerCount} {room.peerCount === 1 ? "peer" : "peers"}
												</span>
											</>
										)}
									</button>
								);
							})}
							{renderSeeAll("chatrooms", chatroomsList.length)}
						</div>
					</HighlightsSection>
				)}

				{subagentCount > 0 && (
					<HighlightsSection sectionKey="subagents" title="Subagents" count={subagentCount} open={!collapsedSections.subagents} onOpenChange={(o) => setSectionOpen("subagents", o)}>
						<div className="mt-2">
							{parsedSubagents.nodes.length > 0 ? (
								<>
									<ul className="-mx-1.5 space-y-0.5">
										{cap("subagents", parsedSubagents.nodes).map((node) => (
											<li key={node.subagentId} data-highlights-subagent={node.subagentId} data-subagent-depth={node.depth}>
												<button
													type="button"
													onClick={() => onSelectDescendant?.({ kind: "subagent", node })}
													style={node.depth > 0 ? { paddingLeft: 8 + Math.min(node.depth, 4) * 10 } : undefined}
													className={HIGHLIGHT_ROW_BTN}
												>
													<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
														<GitFork {...ICON_PROPS} className="shrink-0 text-muted" />
														<span className={cx("size-[5.5px] shrink-0 rounded-full", statusDotTone(node.status))} aria-hidden="true" />
														<span className="truncate">{node.label}</span>
													</span>
													<span className={cx("shrink-0 font-sans text-[11px]", statusTextTone(node.status))}>{node.status}</span>
												</button>
											</li>
										))}
									</ul>
									{renderSeeAll("subagents", parsedSubagents.nodes.length)}
								</>
							) : (
								<div className="flex items-center justify-between gap-2 py-0.5">
									<span className="inline-flex items-center gap-2.5 font-reading text-[13px] text-ink">
										<GitFork {...ICON_PROPS} className="shrink-0 text-muted" />
										<span>Active</span>
									</span>
									<span className="font-sans text-[12px] font-medium text-muted tnum">{subagentCount}</span>
								</div>
							)}
						</div>
					</HighlightsSection>
				)}

				{parsedCouncils.length > 0 && (
					<HighlightsSection sectionKey="councils" title="Council" count={parsedCouncils.length} open={!collapsedSections.councils} onOpenChange={(o) => setSectionOpen("councils", o)}>
						<ul className="-mx-1.5 mt-2 space-y-1">
							{parsedCouncils.map((council) => {
								const target: StopTaskTarget = { kind: "council", councilId: council.councilId };
								const stopping = isStoppingTarget(target);
								return (
									<li key={council.councilId} className="space-y-0.5" data-highlights-council={council.councilId}>
										<div className="flex items-center gap-1">
											<button type="button" onClick={() => onSelectDescendant?.({ kind: "council", council })} className={cx("min-w-0 flex-1", HIGHLIGHT_ROW_BTN)}>
												<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
													<MessageSquare {...ICON_PROPS} className="shrink-0 text-muted" />
													<span className={cx("size-[5.5px] shrink-0 rounded-full", statusDotTone(council.status))} aria-hidden="true" />
													<span className="truncate">{council.title}</span>
												</span>
												<span className={cx("shrink-0 font-sans text-[11px]", statusTextTone(council.status))}>{council.status}</span>
											</button>
											{council.running && onStopTask && (
												<StopTaskMiniButton
													disabled={!connected}
													stopping={stopping}
													ariaLabel={stopping ? `Stopping council ${council.title}` : `Stop council ${council.title}`}
													tipLabel={stopping ? "Stopping Council deliberation…" : "Stop Council deliberation"}
													stopTaskKind="council"
													dataAttrName="data-highlights-stop-council"
													dataAttrValue={council.councilId}
													onClick={() => handleStopTaskClick(target)}
												/>
											)}
										</div>
										<DescendantSubRows
											items={council.advisors}
											getKey={(a) => a.advisorId}
											itemAttrName="data-highlights-council-advisor"
											onSelect={(advisor) => onSelectDescendant?.({ kind: "council_advisor", council, advisor })}
										/>
									</li>
								);
							})}
						</ul>
					</HighlightsSection>
				)}

				{taskCount > 0 && (
					<HighlightsSection sectionKey="tasks" title="Tasks" count={taskCount} open={!collapsedSections.tasks} onOpenChange={(o) => setSectionOpen("tasks", o)}>
						<div className="mt-2">
							<ul className="-mx-1.5 space-y-0.5">
								{visibleHerderRuns.map((run) => {
									const trailing = run.completedSteps !== undefined && run.totalSteps !== undefined ? `${run.completedSteps}/${run.totalSteps}` : run.status;
									const target: StopTaskTarget = run.launchActive ? { kind: "herder_launch", runId: run.runId } : { kind: "herder_run", runId: run.runId };
									const stopping = isStoppingTarget(target);
									return (
										<li key={run.runId} className="space-y-0.5" data-highlights-herder={run.runId}>
											<div className="flex items-center gap-1">
												<button type="button" onClick={() => onSelectDescendant?.({ kind: "herder_run", run })} className={cx("min-w-0 flex-1", HIGHLIGHT_ROW_BTN)}>
													<span className="inline-flex min-w-0 items-center gap-2 font-reading text-[13px] leading-[1.35] text-ink">
														<ListChecks {...ICON_PROPS} className="shrink-0 text-muted" />
														<span className={cx("size-[5.5px] shrink-0 rounded-full", statusDotTone(run.status))} aria-hidden="true" />
														<span className="truncate">{run.title}</span>
													</span>
													<span className={cx("shrink-0 font-sans text-[11px] tnum", statusTextTone(run.status))}>{trailing}</span>
												</button>
												{run.running && onStopTask && (
													<StopTaskMiniButton
														disabled={!connected}
														stopping={stopping}
														ariaLabel={stopping ? `Stopping ${run.title}` : run.launchActive ? `Stop Herder launch ${run.title}` : `Abort Herder run ${run.title}`}
														tipLabel={stopping ? "Stopping…" : run.launchActive ? "Stop Herder Launch" : "Abort Herder Run"}
														stopTaskKind={target.kind}
														dataAttrName="data-highlights-stop-herder"
														dataAttrValue={run.runId}
														onClick={() => handleStopTaskClick(target)}
													/>
												)}
											</div>
											<DescendantSubRows
												items={run.steps}
												getKey={(s) => s.stepId}
												itemAttrName="data-highlights-herder-step"
												onSelect={(step) => onSelectDescendant?.({ kind: "herder_step", run, step })}
											/>
										</li>
									);
								})}
								{visibleProcesses.map((proc, index) => {
									const id = strOf(proc, "id", "name") || `proc-${index}`;
									const label = strOf(proc, "name", "command", "label") || id;
									const status = strOf(proc, "status", "state") || "running";
									return (
										<li key={id} className="flex items-center justify-between gap-2 rounded-[6px] px-2 py-1" data-highlights-process={id}>
											<span className="inline-flex min-w-0 items-center gap-2.5 font-reading text-[13px] leading-[1.35] text-ink">
												<Terminal {...ICON_PROPS} className="shrink-0 text-subtle" />
												<span className="truncate">{label}</span>
											</span>
											<span className={cx("shrink-0 font-sans text-[11px]", statusTextTone(status))}>{status}</span>
										</li>
									);
								})}
							</ul>
							{renderSeeAll("tasks", taskCount)}
						</div>
					</HighlightsSection>
				)}

				{filesList.length > 0 && (
					<HighlightsSection
						sectionKey="changes"
						title="Changes"
						count={filesList.length}
						open={!collapsedSections.changes}
						onOpenChange={(o) => setSectionOpen("changes", o)}
						right={(totalInsertions > 0 || totalDeletions > 0) && <DiffStatBadges insertions={totalInsertions} deletions={totalDeletions} />}
					>
						<div className="mt-2">
							<div className="-mx-1.5 space-y-0.5">
								{cap("changes", filesList).map((file) => (
									<button
										key={file.path}
										type="button"
										onClick={() => onSelectChangedFile?.(file.path)}
										data-highlights-file={file.path}
										{...tip(sanitize(file.path))}
										className={cx(HIGHLIGHT_ROW_BTN, "focus-visible:outline-offset-1")}
									>
										<span className="inline-flex min-w-0 items-center gap-2.5 font-reading text-[13px] leading-[1.35] text-ink">
											<FileDiff {...ICON_PROPS} className="shrink-0 text-muted" />
											<span className="truncate">{basenameOf(file.path)}</span>
										</span>
										<DiffStatBadges insertions={file.insertions} deletions={file.deletions} />
									</button>
								))}
							</div>
							{renderSeeAll("changes", filesList.length)}
						</div>
					</HighlightsSection>
				)}
			</div>
		</aside>
	);
}
