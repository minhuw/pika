/** Floating top-right Session Inspector window for `agent-mode` (`docs/specs/DESIGN_SYSTEM.md`). */

import { ArrowUpRight, ChevronRight, GitBranch, Hash, Plus, RotateCw, Square, Terminal, Wrench, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FileTypeIcon } from "../../components/FileTypeIcon";
import { uiIcon } from "../../components/icons";
import { KubaiInspectorEmptyHero } from "../../components/KubaiIcons";
import { threadSelectionKey } from "../../components/messenger/helpers";
import { Button, cn, IconButton, Pressable, Sheet, SheetContent } from "../../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { ApiContext } from "../../lib/api";
import { useMediaQuery } from "../../lib/hooks";
import { tip } from "../chrome/Tooltips";
import { homePath, paneLabel } from "../client/normalize";
import {
	type AgentAttachEntry,
	type AgentOrchestrationCommand,
	type AgentStopTaskResult,
	type OrchestrationStateSnapshot,
	type OrchestrationWorktreeStatus,
	SETUP_ROLE,
	type StopTaskTarget,
	sanitize,
	type TerminalInfo,
} from "../contract";
import { type AgentMutationMeta, stopTaskTargetKey } from "../optimistic-ledger";
import { type AgentStreamTarget, useOptionalTargetAgentStream } from "./AgentStreamContext";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { type AgentChatroomSummary, fmtRelativeTime } from "./hud/types";
import { InspectorMemoryDrilldown, InspectorRoomDrilldown } from "./InspectorDrilldown";
import { shortAgo } from "./inbox";
import { useInspectorChatrooms } from "./inspectorChatrooms";
import { type InspectorMemoryItem, MAX_MEMORY_OVERVIEW_ROWS, useInspectorMemory } from "./inspectorMemory";
import {
	isWorkerActiveStatus,
	type OrchestrationSelection,
	parseOrchestrationView,
	type UnifiedCouncil,
	type UnifiedHerderRun,
	type UnifiedSwarmCard,
	type UnifiedWorkerNode,
	worktreeBadgeLabel,
} from "./orchestration";
import { ThreadDraft } from "./sidebarShared";
import { WorkingRing } from "./status";
import type { WorkspaceSwarmCardStatus } from "./swarm-board";

const MAX_PREVIEW_ROWS = 4;
const MAX_ORCHESTRATION_PREVIEW = 8;
const NARROW_INSPECTOR_QUERY = "(max-width: 639px)";
const NARROW_INSPECTOR_PANE_PX = 640;
const NARROW_INSPECTOR_DRILLDOWN_PANE_PX = 680;
type CollapsibleSectionKey = "orchestration" | "terminals" | "chatrooms" | "memory" | "processes" | "changes";
type InspectorDrilldownState = null | { kind: "room"; room: string } | { kind: "memory"; noteId?: string; scopeKey?: string };

export interface FloatingHighlightsChangedFile {
	path: string;
	insertions?: number;
	deletions?: number;
}

export interface FloatingHighlightsTerminalItem {
	terminal: TerminalInfo;
	worktreeLabel?: string;
	inCurrentWorktree?: boolean;
	active?: boolean;
}

export interface FloatingHighlightsCardProps {
	open: boolean;
	onClose: () => void;
	orchestrationState?: OrchestrationStateSnapshot;
	terminals?: readonly FloatingHighlightsTerminalItem[];
	home?: string;
	onSelectTerminal?: (terminalId: string) => void;
	onNewTerminal?: () => void;
	onKillTerminal?: (terminal: TerminalInfo) => void;
	onRestartTerminal?: (terminal: TerminalInfo) => void;
	chatrooms?: readonly AgentChatroomSummary[];
	onSelectChatroom?: (room: string) => void;
	/** Active session id used to match server chatroom membership and representative badges. */
	agentSessionId?: string;
	/** In-memory transcript entries for extracting this session's `memory_read` / `memory_save` references. */
	entries?: readonly AgentAttachEntry[];
	projectKey?: string;
	projectName?: string;
	/** Optional deterministic memory fixtures (for design playground and isolated tests). */
	memories?: readonly InspectorMemoryItem[];
	onOpenMemory?: (scopeKey?: string) => void;
	swarmActive?: boolean;
	onClearSwarmSettled?: () => void;
	processes?: readonly Record<string, unknown>[];
	changedFiles?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void;
	onSelectDescendant?: (selection: OrchestrationSelection) => void;
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onOrchestrationCommand?: (command: AgentOrchestrationCommand) => Promise<void>;
	mutationMeta?: AgentMutationMeta;
	streamTarget?: AgentStreamTarget | null;
	connected?: boolean;
	/** Split workspaces mount the card on the outer workspace, so always use the Sheet there instead of measuring one pane. */
	forceSheet?: boolean;
	className?: string;
}

const RED_SET = new Set(["failed", "error"]);
const GREEN_SET = new Set(["done", "completed", "ok", "passed"]);
const YELLOW_SET = new Set(["waiting", "waiting_input", "waiting_approval", "blocked", "conflict"]);
const BLUE_SET = new Set(["running", "working", "active", "doing", "queued", "launching", "deliberating"]);

const statusDotTone = (s: string) => {
	const l = s.toLowerCase();
	return RED_SET.has(l)
		? "bg-red-glyph"
		: GREEN_SET.has(l)
			? "bg-green-glyph"
			: YELLOW_SET.has(l)
				? "bg-yellow-glyph"
				: BLUE_SET.has(l)
					? "bg-blue-glyph"
					: "bg-subtle";
};
const statusTextTone = (s: string) => {
	const l = s.toLowerCase();
	return RED_SET.has(l) ? "text-red" : GREEN_SET.has(l) ? "text-green" : YELLOW_SET.has(l) ? "text-yellow" : "text-subtle";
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

function worktreeBadgeTone(status: OrchestrationWorktreeStatus): string {
	switch (status) {
		case "conflict":
			return "bg-yellow-soft text-yellow";
		case "merged":
			return "bg-green-soft text-green";
		case "active":
			return "bg-blue-soft text-blue";
		case "kept":
			return "bg-hover text-muted";
		case "cleaned":
			return "bg-soft text-subtle";
	}
}

const HIGHLIGHT_ROW_CLS = "h-7 w-full gap-1.5 rounded-sm px-2 text-ui text-ink duration-[120ms] select-none hover:bg-menu-hi";
const HIGHLIGHT_ROW_STACK_BASE = "w-full min-w-0 rounded-sm px-2 text-ui text-ink duration-[120ms] select-none hover:bg-menu-hi";
const HIGHLIGHT_ICON_SLOT = "inline-flex w-3.5 shrink-0 items-center justify-center";
const HIGHLIGHT_REVEAL =
	"[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/sec:opacity-100 [@media(hover:hover)]:group-focus-within/sec:opacity-100";
const HIDE_ON_ROW_HOVER = "[@media(hover:hover)]:group-hover/row:opacity-0 [@media(hover:hover)]:group-focus-within/row:opacity-0";
const ROW_ACTIONS_CLS =
	"absolute top-0 right-1 flex h-7 items-center gap-0.5 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within/row:pointer-events-auto [@media(hover:hover)]:group-focus-within/row:opacity-100 [@media(hover:hover)]:group-hover/row:pointer-events-auto [@media(hover:hover)]:group-hover/row:opacity-100";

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
		<span className="shrink-0 font-sans text-meta font-normal tnum">
			{ins > 0 && <span className="text-green">+{ins}</span>}
			{ins > 0 && del > 0 ? " " : null}
			{del > 0 && <span className="text-red">−{del}</span>}
		</span>
	);
}

function QuietDiffStat({ insertions, deletions }: { insertions: number | undefined; deletions: number | undefined }) {
	const ins = posNum(insertions);
	const del = posNum(deletions);
	if (!ins && !del) return null;
	return (
		<span className="shrink-0 font-sans text-meta text-muted tnum">
			{ins > 0 ? `+${ins}` : ""}
			{ins > 0 && del > 0 ? " " : ""}
			{del > 0 ? `−${del}` : ""}
		</span>
	);
}

function WorktreeMiniBadge({ status, branch }: { status: OrchestrationWorktreeStatus; branch?: string }) {
	return (
		<span
			data-worker-worktree-status={status}
			{...(branch ? tip(`${branch} (${status})`) : {})}
			className={cn(
				"inline-flex shrink-0 items-center gap-1 rounded-xs px-1 py-px font-sans text-meta font-medium",
				worktreeBadgeTone(status),
			)}
		>
			<GitBranch {...uiIcon(14)} className="shrink-0" />
			<span>{worktreeBadgeLabel(status)}</span>
		</span>
	);
}

function HighlightsSection(props: {
	sectionKey: CollapsibleSectionKey;
	title: string;
	count?: string | number;
	open: boolean;
	onOpenChange: (isOpen: boolean) => void;
	right?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="group/sec" data-highlights-section={props.sectionKey}>
			<Collapsible open={props.open} onOpenChange={props.onOpenChange}>
				<div className="flex min-h-11 items-center justify-between gap-1 px-2 sm:min-h-0 sm:h-6">
					<CollapsibleTrigger
						type="button"
						data-highlights-toggle={props.sectionKey}
						className="flex h-11 min-w-0 flex-1 items-center gap-1 rounded-sm text-left transition-colors duration-[120ms] outline-none hover:bg-menu-hi focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph sm:h-6"
					>
						<h3 className="min-w-0 truncate font-sans text-meta font-medium text-subtle">{props.title}</h3>
						{props.count !== undefined && <span className="shrink-0 font-sans text-meta text-subtle tnum">{props.count}</span>}
						<ChevronRight
							{...uiIcon(14)}
							className={cn(
								"shrink-0 text-subtle transition-transform duration-[120ms]",
								props.open && "rotate-90",
								props.open && HIGHLIGHT_REVEAL,
							)}
						/>
					</CollapsibleTrigger>
					{props.right && <div className="flex shrink-0 items-center gap-1.5">{props.right}</div>}
				</div>
				<CollapsiblePanel className="my-0 py-0">
					<div className="mt-0.5 flex flex-col gap-0.5">{props.children}</div>
				</CollapsiblePanel>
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
		<IconButton
			label={props.ariaLabel}
			type="button"
			disabled={props.disabled || props.stopping}
			aria-busy={props.stopping || undefined}
			onClick={props.onClick}
			{...{ [props.dataAttrName]: props.dataAttrValue }}
			data-stop-task={props.stopTaskKind}
			data-stop-task-pending={props.stopping ? "true" : undefined}
			{...tip(props.tipLabel)}
			className="hover:bg-red/10 hover:text-red"
			size="icon-xs"
		>
			{props.stopping ? <WorkingRing size={14} /> : <Square {...uiIcon(14)} className="shrink-0" />}
		</IconButton>
	);
}

function DescendantSubRows<T extends { label: string; status: string; worktreeBranch?: string }>(props: {
	items: readonly T[];
	getKey: (item: T) => string;
	itemAttrName: string;
	onSelect: (item: T) => void;
}) {
	if (props.items.length === 0) return null;
	return (
		<ul className="flex flex-col gap-0.5 pl-4">
			{props.items.map((item) => {
				const id = props.getKey(item);
				return (
					<li key={id} {...{ [props.itemAttrName]: id }}>
						<Pressable
							variant="row"
							type="button"
							onClick={() => props.onSelect(item)}
							{...(item.worktreeBranch ? tip(`${item.label} (${item.worktreeBranch})`) : {})}
							className={HIGHLIGHT_ROW_CLS}
						>
							<span className={HIGHLIGHT_ICON_SLOT}>
								<span className={cn("size-1.5 shrink-0 rounded-full", statusDotTone(item.status))} aria-hidden="true" />
							</span>
							<span className="min-w-0 flex-1 truncate">{item.label}</span>
							<span className={cn("shrink-0 font-sans text-meta", statusTextTone(item.status))}>{item.status}</span>
						</Pressable>
					</li>
				);
			})}
		</ul>
	);
}

type OrchestrationFeedItem =
	| { kind: "card"; key: string; card: UnifiedSwarmCard }
	| { kind: "herder"; key: string; run: UnifiedHerderRun }
	| { kind: "worker"; key: string; worker: UnifiedWorkerNode }
	| { kind: "council"; key: string; council: UnifiedCouncil };

function stopTargetToCommand(target: StopTaskTarget): AgentOrchestrationCommand {
	switch (target.kind) {
		case "worker":
			return { type: "orchestration", action: "worker_stop", workerId: target.workerId };
		case "herder_launch":
			return { type: "orchestration", action: "herder_stop", runId: target.runId, scope: "launch" };
		case "herder_run":
			return { type: "orchestration", action: "herder_stop", runId: target.runId, scope: "run" };
		case "council":
			return { type: "orchestration", action: "council_stop", councilId: target.councilId };
		default:
			return { type: "orchestration", action: "worker_stop", workerId: String((target as { workerId?: string }).workerId ?? "") };
	}
}

export function FloatingHighlightsCard({
	open,
	onClose,
	orchestrationState: propOrchestrationState,
	terminals,
	home,
	onSelectTerminal,
	onNewTerminal,
	onKillTerminal,
	onRestartTerminal,
	chatrooms: propChatrooms,
	onSelectChatroom: propOnSelectChatroom,
	agentSessionId,
	entries,
	projectKey,
	projectName,
	memories: injectedMemories,
	onOpenMemory: propOnOpenMemory,
	swarmActive = false,
	onClearSwarmSettled,
	processes: propProcesses,
	changedFiles,
	onSelectChangedFile,
	onSelectDescendant,
	onStopTask,
	onOrchestrationCommand,
	mutationMeta,
	streamTarget,
	connected = true,
	forceSheet = false,
	className,
}: FloatingHighlightsCardProps) {
	const api = useContext(ApiContext);
	const hudCtx = useHudTelemetry();
	const narrowViewport = useMediaQuery(NARROW_INSPECTOR_QUERY);
	const paneAnchorRef = useRef<HTMLSpanElement>(null);
	const asideRef = useRef<HTMLElement | null>(null);
	const restoreFocusRef = useRef<HTMLElement | null>(null);
	const floatingOpenRef = useRef(false);
	const drilldownRef = useRef<InspectorDrilldownState>(null);
	const [paneWidth, setPaneWidth] = useState(() => (typeof window === "undefined" ? 1024 : window.innerWidth));
	const stream = useOptionalTargetAgentStream(open, streamTarget);
	const [collapsedSections, setCollapsedSections] = useState<Partial<Record<CollapsibleSectionKey, boolean>>>({
		chatrooms: true,
		memory: true,
	});
	const [expandedLists, setExpandedLists] = useState<Partial<Record<CollapsibleSectionKey, boolean>>>({});
	const [drilldown, setDrilldown] = useState<InspectorDrilldownState>(null);
	const [localStopping, setLocalStopping] = useState<ReadonlySet<string>>(() => new Set());

	const liveChatrooms = propChatrooms ?? stream?.telemetry?.chatrooms ?? hudCtx?.chatrooms ?? hudCtx?.telemetry?.chatrooms ?? [];
	const inspectorChatrooms = useInspectorChatrooms({
		enabled: open,
		telemetryChatrooms: liveChatrooms,
		...(agentSessionId ? { sessionId: agentSessionId } : {}),
		...(projectKey ? { projectKey } : {}),
		disableFetch: propChatrooms !== undefined,
	});
	const chatroomsList = inspectorChatrooms.chatrooms;
	const memory = useInspectorMemory({
		enabled: open,
		...(entries ? { entries } : {}),
		...(projectKey ? { projectKey } : {}),
		...(projectName ? { projectName } : {}),
		chatrooms: chatroomsList,
		...(injectedMemories !== undefined ? { injectedMemories } : {}),
	});

	useEffect(() => {
		if (!open) setDrilldown(null);
	}, [open]);

	// The floating card yields to the Sheet when its pane is too narrow for the card plus readable prose.
	useLayoutEffect(() => {
		if (!open) return;
		const pane = paneAnchorRef.current?.parentElement;
		if (!pane) return;
		const measure = (width: number) => {
			if (width > 0) setPaneWidth(width);
		};
		measure(pane.getBoundingClientRect().width);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0];
			const width = entry && entry.contentRect.width > 0 ? entry.contentRect.width : pane.getBoundingClientRect().width;
			measure(width);
		});
		observer.observe(pane);
		return () => observer.disconnect();
	}, [open]);

	const targetAgentId = streamTarget?.agentId;
	useEffect(() => {
		setDrilldown(null);
	}, [targetAgentId]);

	const narrow = forceSheet || narrowViewport || paneWidth < (drilldown ? NARROW_INSPECTOR_DRILLDOWN_PANE_PX : NARROW_INSPECTOR_PANE_PX);
	const floatingOpen = open && !narrow;

	// The floating overview has no visible title bar or close button, so opening it moves focus from the opener
	// into the aside (Escape then closes the inspector instead of reaching the composer) and closing restores it.
	useEffect(() => {
		if (!floatingOpen) return;
		const aside = asideRef.current;
		if (!floatingOpenRef.current) {
			const active = document.activeElement;
			restoreFocusRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
			aside?.focus({ preventScroll: true });
		}
		floatingOpenRef.current = true;
		return () => {
			floatingOpenRef.current = false;
			const restore = restoreFocusRef.current;
			restoreFocusRef.current = null;
			const active = document.activeElement;
			const focusInside =
				!active || active === document.body || active === document.documentElement || active === aside || Boolean(aside?.contains(active));
			if (restore?.isConnected && focusInside) restore.focus({ preventScroll: true });
		};
	}, [floatingOpen]);

	// Overview rows and drilldown back buttons unmount on transition; keep keyboard focus inside the aside so Escape keeps working.
	useEffect(() => {
		if (drilldownRef.current === drilldown) return;
		drilldownRef.current = drilldown;
		if (!floatingOpen) return;
		const aside = asideRef.current;
		if (!aside) return;
		const active = document.activeElement;
		if (!active || active === document.body || active === document.documentElement || !active.isConnected) {
			aside.focus({ preventScroll: true });
		}
	}, [drilldown, floatingOpen]);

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

	const canStop = Boolean(onStopTask || onOrchestrationCommand);

	/** Selecting a descendant swaps the single right slot to the detail view; parents unmount this overview window and any mobile Sheet. */
	const selectDescendant = (selection: OrchestrationSelection) => onSelectDescendant?.(selection);

	const handleStopTaskClick = (target: StopTaskTarget) => {
		if (!canStop) return;
		const key = stopTaskTargetKey(target);
		if (mutationMeta?.stoppingTasks.has(key) || localStopping.has(key)) return;
		setStopping(key, true);
		const promise = onStopTask ? onStopTask(target) : onOrchestrationCommand!(stopTargetToCommand(target));
		void Promise.resolve(promise).finally(() => setStopping(key, false));
	};

	if (!open) return null;

	const setSectionOpen = (key: CollapsibleSectionKey, isOpen: boolean) => setCollapsedSections((cur) => ({ ...cur, [key]: !isOpen }));
	const cap = <T,>(sec: CollapsibleSectionKey, list: readonly T[], limit = MAX_PREVIEW_ROWS) =>
		expandedLists[sec] || list.length <= limit + 1 ? list : list.slice(0, limit);
	const renderSeeAll = (section: CollapsibleSectionKey, total: number, limit = MAX_PREVIEW_ROWS) =>
		total > limit + 1 ? (
			<Pressable
				variant="row"
				type="button"
				aria-expanded={Boolean(expandedLists[section])}
				onClick={() => setExpandedLists((cur) => ({ ...cur, [section]: !cur[section] }))}
				data-highlights-see-all={section}
				className="h-7 w-full gap-1.5 rounded-sm px-2 text-meta text-subtle duration-[120ms] select-none hover:bg-menu-hi hover:text-ink"
			>
				<span className={HIGHLIGHT_ICON_SLOT}>
					<ChevronRight
						{...uiIcon(14)}
						className={cn("shrink-0 text-subtle transition-transform duration-[120ms]", expandedLists[section] && "rotate-90")}
					/>
				</span>
				<span>{expandedLists[section] ? "Fewer" : `${total - limit} more`}</span>
			</Pressable>
		) : null;

	const resolvedOrchState = stream?.orchestrationState ?? propOrchestrationState;
	const orchView = parseOrchestrationView(resolvedOrchState, { swarmActive });

	const orchFeed: OrchestrationFeedItem[] = [
		...orchView.cards.map((card): OrchestrationFeedItem => ({ kind: "card", key: `card:${card.id}`, card })),
		...orchView.herderRuns.map((run): OrchestrationFeedItem => ({ kind: "herder", key: `herder:${run.runId}`, run })),
		...orchView.standaloneWorkers.map((worker): OrchestrationFeedItem => ({ kind: "worker", key: `worker:${worker.id}`, worker })),
		...orchView.councils.map((council): OrchestrationFeedItem => ({ kind: "council", key: `council:${council.councilId}`, council })),
	];

	const activeStandaloneCount = orchView.standaloneWorkers.filter((w) => w.active).length;
	const failedStandaloneCount = orchView.standaloneWorkers.filter((w) => w.status === "failed").length;
	const summaryBadges: Array<{ key: string; label: string; tone: string }> = [];
	if (orchView.summary.blockedCards > 0)
		summaryBadges.push({ key: "blocked", label: `${orchView.summary.blockedCards} blocked`, tone: "text-yellow" });
	if (orchView.summary.conflictWorkers > 0)
		summaryBadges.push({ key: "conflict", label: `${orchView.summary.conflictWorkers} conflict`, tone: "text-yellow" });
	if (orchView.summary.doingCards > 0)
		summaryBadges.push({ key: "doing", label: `${orchView.summary.doingCards} doing`, tone: "text-blue" });
	if (activeStandaloneCount > 0) summaryBadges.push({ key: "running", label: `${activeStandaloneCount} running`, tone: "text-blue" });
	if (orchView.summary.todoCards > 0) summaryBadges.push({ key: "todo", label: `${orchView.summary.todoCards} todo`, tone: "text-muted" });
	if (orchView.summary.failedCards + failedStandaloneCount > 0) {
		summaryBadges.push({ key: "failed", label: `${orchView.summary.failedCards + failedStandaloneCount} failed`, tone: "text-red" });
	}
	if (orchView.summary.doneCards > 0) summaryBadges.push({ key: "done", label: `${orchView.summary.doneCards} done`, tone: "text-green" });
	if (orchView.summary.droppedCards > 0)
		summaryBadges.push({ key: "dropped", label: `${orchView.summary.droppedCards} dropped`, tone: "text-subtle" });

	const orchCountLabel =
		orchView.summary.totalItems > 0
			? orchView.summary.activeItems !== orchView.summary.totalItems
				? `${orchView.summary.activeItems}/${orchView.summary.totalItems}`
				: orchView.summary.totalItems
			: undefined;

	const terminalsList = terminals ?? [];
	const liveTerminalsCount = terminalsList.filter((item) => item.terminal.exited === undefined).length;
	const terminalsCountLabel =
		terminalsList.length > 0
			? liveTerminalsCount !== terminalsList.length
				? `${liveTerminalsCount}/${terminalsList.length}`
				: terminalsList.length
			: undefined;

	const onSelectChatroom = propOnSelectChatroom ?? hudCtx?.onSelectChatroom;
	const onOpenMemory = propOnOpenMemory ?? hudCtx?.onOpenMemory;
	const totalChatroomUnread = chatroomsList.reduce((acc, r) => acc + (r.unread > 0 ? r.unread : 0), 0);
	const hasChatroomsSection = chatroomsList.length > 0 || Boolean(onSelectChatroom);
	const totalMemoryNotes = memory.totalScopeNotes > 0 ? memory.totalScopeNotes : memory.totalAllNotes;
	const memoryBadgeCount = memory.recentlyReferred.length > 0 ? memory.recentlyReferred.length : totalMemoryNotes;
	const hasMemorySection = memoryBadgeCount > 0;
	const processList = (stream?.hasProcesses ? stream.processes : propProcesses) ?? [];
	const filesList = changedFiles ?? [];
	const hasAnySection =
		orchView.hasOrchestration ||
		terminalsList.length > 0 ||
		hasChatroomsSection ||
		hasMemorySection ||
		processList.length > 0 ||
		filesList.length > 0;

	const totalInsertions = filesList.reduce((acc, f) => acc + posNum(f.insertions), 0);
	const totalDeletions = filesList.reduce((acc, f) => acc + posNum(f.deletions), 0);
	const isDrilledDown = drilldown !== null;
	const now = Date.now();

	const inspectorMode = drilldown ? drilldown.kind : "overview";
	const paneAnchor = <span ref={paneAnchorRef} hidden aria-hidden="true" data-inspector-anchor="" />;
	const handleInspectorKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		if (event.key !== "Escape") return;
		if (drilldown) {
			event.stopPropagation();
			setDrilldown(null);
			return;
		}
		if (!narrow) {
			event.stopPropagation();
			onClose();
		}
	};
	const inspectorContent = (
		<>
			{drilldown?.kind === "room" ? (
				<InspectorRoomDrilldown
					roomName={drilldown.room}
					sheet={narrow}
					onBack={() => setDrilldown(null)}
					onClose={onClose}
					{...(onSelectChatroom ? { onOpenFullRoom: (room) => onSelectChatroom(room) } : {})}
				/>
			) : drilldown?.kind === "memory" ? (
				<InspectorMemoryDrilldown
					memory={memory}
					sheet={narrow}
					{...(drilldown.noteId ? { initialNoteId: drilldown.noteId } : {})}
					{...(drilldown.scopeKey ? { initialScopeKey: drilldown.scopeKey } : {})}
					onBack={() => setDrilldown(null)}
					onClose={onClose}
					{...(onOpenMemory ? { onOpenFullMemory: onOpenMemory } : {})}
				/>
			) : (
				<>
					{narrow ? (
						<div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line pr-2 pl-4">
							<h2 className="truncate font-sans text-ui font-semibold text-ink">Inspector</h2>
							<IconButton
								label="Close inspector"
								type="button"
								onClick={onClose}
								data-highlights-close=""
								{...tip("Hide inspector")}
								className="max-sm:size-11"
							>
								<X {...uiIcon(14)} className="shrink-0" />
							</IconButton>
						</div>
					) : (
						<h2 className="sr-only">Inspector</h2>
					)}

					<div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-1.5">
						{!hasAnySection && (
							<div className="flex flex-col items-start px-3 py-4" data-highlights-empty="">
								<KubaiInspectorEmptyHero size={32} className="mb-2.5" />
								<p className="font-sans text-talk font-medium text-muted">Nothing active</p>
								<p className="mt-1 font-sans text-meta text-subtle">
									Orchestration, terminals, chatrooms, memory, processes, and changed files appear here while this session works.
								</p>
								{onNewTerminal && (
									<Button
										variant="secondary"
										size="xs"
										type="button"
										disabled={!connected}
										onClick={onNewTerminal}
										data-highlights-new-terminal=""
										className="mt-3 inline-flex h-6 items-center gap-1.5 rounded-sm px-2 font-sans text-meta font-medium text-ink"
									>
										<Plus {...uiIcon(14)} />
										<span>New shell</span>
									</Button>
								)}
							</div>
						)}

						{orchView.hasOrchestration && (
							<HighlightsSection
								sectionKey="orchestration"
								title="Orchestration"
								count={orchCountLabel}
								open={!collapsedSections.orchestration}
								onOpenChange={(o) => setSectionOpen("orchestration", o)}
								right={
									orchView.summary.settledCards > 0 && onClearSwarmSettled ? (
										<Button
											variant="ghost"
											size="xs"
											type="button"
											disabled={!connected}
											onClick={onClearSwarmSettled}
											data-highlights-clear-swarm=""
											{...tip("Clear settled Swarm cards")}
											className="rounded-xs px-1.5 py-0.5 font-sans text-meta font-medium text-subtle transition-colors duration-[120ms] hover:bg-hover hover:text-ink disabled:opacity-45"
										>
											Clear
										</Button>
									) : undefined
								}
							>
								{orchFeed.length > 0 ? (
									<>
										{summaryBadges.length > 0 && (
											<div
												className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 px-2 font-sans text-meta font-medium tnum"
												data-highlights-orchestration-summary=""
												data-highlights-swarm-summary=""
											>
												{summaryBadges.map((badge) => (
													<span key={badge.key} className={badge.tone}>
														{badge.label}
													</span>
												))}
											</div>
										)}
										<ul className="flex flex-col gap-0.5">
											{cap("orchestration", orchFeed, MAX_ORCHESTRATION_PREVIEW).map((entry) => {
												if (entry.kind === "card") {
													const { card } = entry;
													const worker = card.worker;
													const relTime = fmtRelativeTime(card.updatedAt);
													const isConflict = worker?.worktree?.status === "conflict";
													const tipText = [
														card.title,
														`[${card.status}]`,
														card.agent && `@${card.agent}`,
														worker?.activeTool && `tool: ${worker.activeTool}`,
														worker?.worktree && `${worker.worktree.branch} (${worker.worktree.status})`,
														card.note,
													]
														.filter(Boolean)
														.join(" — ");
													const workerRunning = Boolean(worker && isWorkerActiveStatus(worker.status));
													const stopTarget: StopTaskTarget | null =
														worker && workerRunning ? { kind: "worker", workerId: worker.id } : null;
													const stopping = stopTarget ? isStoppingTarget(stopTarget) : false;
													return (
														<li
															key={entry.key}
															data-highlights-swarm-card={card.id}
															data-swarm-card-status={card.status}
															className={cn(
																"rounded-sm transition-colors duration-[120ms]",
																(card.status === "blocked" || isConflict) && "bg-yellow-soft/45",
															)}
														>
															<div className="flex items-start gap-1">
																<Pressable
																	variant="stack"
																	type="button"
																	onClick={() => selectDescendant({ kind: "swarm_card", card, ...(worker ? { worker } : {}) })}
																	{...tip(tipText)}
																	className="min-w-0 flex-1 gap-0 rounded-sm px-2 text-left text-ui text-ink transition-colors duration-[120ms] hover:bg-menu-hi"
																>
																	<div className="flex h-7 items-center gap-1.5">
																		<span className={HIGHLIGHT_ICON_SLOT}>
																			<span
																				className={cn("size-1.5 shrink-0 rounded-full", SWARM_DOT_TONES[card.status])}
																				aria-hidden="true"
																			/>
																		</span>
																		<span
																			className={cn(
																				"min-w-0 flex-1 truncate",
																				(card.status === "done" || card.status === "dropped") && "text-muted",
																				card.status === "dropped" && "line-through",
																			)}
																		>
																			{card.title}
																		</span>
																		<span className={cn("shrink-0 font-sans text-meta font-medium", SWARM_TEXT_TONES[card.status])}>
																			{card.status}
																		</span>
																	</div>
																	{(card.agent || worker || card.note) && (
																		<div className="space-y-0.5 pb-1 pl-5">
																			{(card.agent || worker?.activeTool || worker?.worktree) && (
																				<div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-sans text-meta text-subtle">
																					{(card.agent || worker?.role) && (
																						<span className="max-w-[120px] truncate font-mono text-meta text-muted">
																							{card.agent ? `@${card.agent}` : worker?.role}
																						</span>
																					)}
																					{worker?.activeTool && (
																						<span
																							className="inline-flex max-w-[96px] shrink-0 items-center gap-1 font-mono text-meta text-subtle"
																							data-worker-active-tool=""
																						>
																							<Wrench {...uiIcon(14)} className="shrink-0" />
																							<span className="truncate">{worker.activeTool}</span>
																						</span>
																					)}
																					{worker?.worktree ? (
																						<span className="ml-auto shrink-0">
																							<WorktreeMiniBadge status={worker.worktree.status} branch={worker.worktree.branch} />
																						</span>
																					) : (
																						relTime && <span className="ml-auto shrink-0 tnum">{relTime}</span>
																					)}
																				</div>
																			)}
																			{card.note && (
																				<p className="line-clamp-2 font-reading text-talk text-muted" data-swarm-card-note="">
																					{card.note}
																				</p>
																			)}
																		</div>
																	)}
																</Pressable>
																{stopTarget && canStop && (
																	<div className="flex h-7 shrink-0 items-center pr-1">
																		<StopTaskMiniButton
																			disabled={!connected}
																			stopping={stopping}
																			ariaLabel={stopping ? `Stopping worker ${worker!.role}` : `Stop worker ${worker!.role}`}
																			tipLabel={stopping ? "Stopping worker…" : "Stop worker"}
																			stopTaskKind="worker"
																			dataAttrName="data-highlights-stop-worker"
																			dataAttrValue={worker!.id}
																			onClick={() => handleStopTaskClick(stopTarget)}
																		/>
																	</div>
																)}
															</div>
														</li>
													);
												}

												if (entry.kind === "herder") {
													const { run } = entry;
													const trailing =
														run.completedSteps !== undefined && run.totalSteps !== undefined
															? `${run.completedSteps}/${run.totalSteps}`
															: run.status;
													const target: StopTaskTarget = run.launchActive
														? { kind: "herder_launch", runId: run.runId }
														: { kind: "herder_run", runId: run.runId };
													const stopping = isStoppingTarget(target);
													return (
														<li key={entry.key} className="space-y-0.5" data-highlights-herder={run.runId}>
															<div className="flex items-center gap-1">
																<Pressable
																	variant="row"
																	type="button"
																	onClick={() => selectDescendant({ kind: "herder_run", run })}
																	className={cn("min-w-0 flex-1", HIGHLIGHT_ROW_CLS)}
																>
																	<span className={HIGHLIGHT_ICON_SLOT}>
																		<span className={cn("size-1.5 shrink-0 rounded-full", statusDotTone(run.status))} aria-hidden="true" />
																	</span>
																	<span className="min-w-0 flex-1 truncate">{run.title}</span>
																	<span className={cn("shrink-0 font-sans text-meta tnum", statusTextTone(run.status))}>{trailing}</span>
																</Pressable>
																{run.running && canStop && (
																	<StopTaskMiniButton
																		disabled={!connected}
																		stopping={stopping}
																		ariaLabel={
																			stopping
																				? `Stopping ${run.title}`
																				: run.launchActive
																					? `Stop Herder launch ${run.title}`
																					: `Abort Herder run ${run.title}`
																		}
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
																onSelect={(step) =>
																	selectDescendant({
																		kind: "herder_step",
																		run,
																		step,
																		...(step.worker ? { worker: step.worker } : {}),
																	})
																}
															/>
														</li>
													);
												}

												if (entry.kind === "worker") {
													const { worker } = entry;
													const isConflict = worker.worktree?.status === "conflict";
													const showRowStop = worker.active && canStop;
													const stopTarget: StopTaskTarget = { kind: "worker", workerId: worker.id };
													const stopping = isStoppingTarget(stopTarget);
													return (
														<li
															key={entry.key}
															data-highlights-worker={worker.id}
															data-highlights-subagent={worker.id}
															data-subagent-depth={worker.depth}
															className={cn("rounded-sm", isConflict && "bg-yellow-soft/45")}
														>
															<div className="flex items-start gap-1">
																<Pressable
																	variant="stack"
																	type="button"
																	onClick={() => selectDescendant({ kind: "worker", worker })}
																	style={worker.depth > 0 ? { paddingLeft: 8 + Math.min(worker.depth, 4) * 10 } : undefined}
																	className="min-w-0 flex-1 gap-0 rounded-sm px-2 text-left text-ui text-ink transition-colors duration-[120ms] hover:bg-menu-hi"
																>
																	<div className="flex h-7 items-center gap-1.5">
																		<span className={HIGHLIGHT_ICON_SLOT}>
																			<span
																				className={cn("size-1.5 shrink-0 rounded-full", statusDotTone(worker.status))}
																				aria-hidden="true"
																			/>
																		</span>
																		<span className="min-w-0 flex-1 truncate">{worker.label}</span>
																		<span className={cn("shrink-0 font-sans text-meta", statusTextTone(worker.status))}>
																			{worker.status}
																		</span>
																	</div>
																	{(worker.activeTool || worker.worktree) && (
																		<div className="flex items-center justify-between gap-1.5 pb-1 pl-5 font-sans text-meta text-subtle">
																			<span className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-meta">
																				{worker.activeTool && (
																					<>
																						<Wrench {...uiIcon(14)} className="shrink-0" />
																						<span className="truncate">{worker.activeTool}</span>
																					</>
																				)}
																			</span>
																			{worker.worktree && (
																				<WorktreeMiniBadge status={worker.worktree.status} branch={worker.worktree.branch} />
																			)}
																		</div>
																	)}
																</Pressable>
																{showRowStop && (
																	<div className="flex h-7 shrink-0 items-center pr-1">
																		<StopTaskMiniButton
																			disabled={!connected}
																			stopping={stopping}
																			ariaLabel={stopping ? `Stopping worker ${worker.label}` : `Stop worker ${worker.label}`}
																			tipLabel={stopping ? "Stopping worker…" : "Stop worker"}
																			stopTaskKind="worker"
																			dataAttrName="data-highlights-stop-worker"
																			dataAttrValue={worker.id}
																			onClick={() => handleStopTaskClick(stopTarget)}
																		/>
																	</div>
																)}
															</div>
														</li>
													);
												}

												const { council } = entry;
												const target: StopTaskTarget = { kind: "council", councilId: council.councilId };
												const stopping = isStoppingTarget(target);
												return (
													<li key={entry.key} className="space-y-0.5" data-highlights-council={council.councilId}>
														<div className="flex items-center gap-1">
															<Pressable
																variant="row"
																type="button"
																onClick={() => selectDescendant({ kind: "council", council })}
																className={cn("min-w-0 flex-1", HIGHLIGHT_ROW_CLS)}
															>
																<span className={HIGHLIGHT_ICON_SLOT}>
																	<span
																		className={cn("size-1.5 shrink-0 rounded-full", statusDotTone(council.status))}
																		aria-hidden="true"
																	/>
																</span>
																<span className="min-w-0 flex-1 truncate">{council.title}</span>
																<span className={cn("shrink-0 font-sans text-meta", statusTextTone(council.status))}>{council.status}</span>
															</Pressable>
															{council.running && canStop && (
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
															onSelect={(advisor) =>
																selectDescendant({
																	kind: "council_advisor",
																	council,
																	advisor,
																	...(advisor.worker ? { worker: advisor.worker } : {}),
																})
															}
														/>
													</li>
												);
											})}
										</ul>
										{renderSeeAll("orchestration", orchFeed.length, MAX_ORCHESTRATION_PREVIEW)}
									</>
								) : (
									<p className="px-2 py-1 font-sans text-talk text-subtle" data-highlights-swarm-empty="">
										Swarm mode active — no tasks or workers yet.
									</p>
								)}
							</HighlightsSection>
						)}

						{terminalsList.length > 0 && (
							<HighlightsSection
								sectionKey="terminals"
								title="Terminals"
								count={terminalsCountLabel}
								open={!collapsedSections.terminals}
								onOpenChange={(o) => setSectionOpen("terminals", o)}
								right={
									onNewTerminal ? (
										<IconButton
											label="New shell"
											type="button"
											disabled={!connected}
											onClick={onNewTerminal}
											data-highlights-new-terminal=""
											{...tip("New shell in current worktree")}
											size="icon-xs"
											className="-mr-1"
										>
											<Plus {...uiIcon(14)} />
										</IconButton>
									) : undefined
								}
							>
								<ul className="flex flex-col gap-0.5">
									{cap("terminals", terminalsList).map((item) => {
										const { terminal, worktreeLabel, active, inCurrentWorktree } = item;
										const running = terminal.exited === undefined;
										const exitCode = terminal.exited?.code;
										const exitSignal = terminal.exited?.signal;
										const exitFailed = !running && (exitCode !== 0 || Boolean(exitSignal));
										const label = paneLabel(terminal);
										const shortCwd = homePath(sanitize(terminal.cwd), home);
										const statusLabel = running ? shortAgo(terminal.createdAt, now) : exitSignal ? exitSignal : `exit ${exitCode ?? 0}`;
										const actionCount = Number(!running && Boolean(onRestartTerminal)) + Number(Boolean(onKillTerminal));
										const hasActions = actionCount > 0;
										const hasDetail = !inCurrentWorktree && Boolean(worktreeLabel);
										const tipParts = [
											label,
											running ? `running · PID ${terminal.pid}` : exitSignal ? `exited (${exitSignal})` : `exited (${exitCode ?? 0})`,
											terminal.role === SETUP_ROLE ? "setup" : "",
											shortCwd,
											worktreeLabel ? `worktree: ${worktreeLabel}` : "",
										]
											.filter(Boolean)
											.join(" — ");
										return (
											<li
												key={terminal.terminalId}
												data-highlights-terminal-item={terminal.terminalId}
												data-terminal-state={running ? "running" : "exited"}
												className={cn("group/row relative rounded-sm transition-colors duration-[120ms]", active && "bg-soft")}
											>
												<Pressable
													variant="stack"
													type="button"
													onClick={() => onSelectTerminal?.(terminal.terminalId)}
													aria-current={active ? "true" : undefined}
													data-highlights-terminal={terminal.terminalId}
													{...tip(tipParts)}
													className={cn(
														HIGHLIGHT_ROW_STACK_BASE,
														hasDetail ? "gap-0" : "h-7 gap-1.5",
														hasActions && (actionCount > 1 ? "[@media(hover:none)]:pr-14" : "[@media(hover:none)]:pr-8"),
													)}
												>
													<span className="flex h-7 items-center gap-1.5">
														<span className={HIGHLIGHT_ICON_SLOT}>
															<span
																className={cn(
																	"size-1.5 shrink-0 rounded-full",
																	running ? "bg-green-glyph" : exitFailed ? "bg-red-glyph" : "bg-subtle",
																)}
																aria-hidden="true"
															/>
														</span>
														<span className={cn("min-w-0 flex-1 truncate", !running && "text-muted")}>{label}</span>
														<span className="grid shrink-0 items-center">
															<span
																className={cn(
																	"col-start-1 row-start-1 justify-self-end font-sans text-meta tnum",
																	exitFailed ? "text-red" : "text-subtle",
																	hasActions && HIDE_ON_ROW_HOVER,
																)}
															>
																{statusLabel}
															</span>
															{hasActions && (
																<span aria-hidden="true" className={cn("col-start-1 row-start-1", actionCount > 1 ? "w-12" : "w-6")} />
															)}
														</span>
													</span>
													{!inCurrentWorktree && worktreeLabel && (
														<span className="truncate pb-1 pl-5 font-sans text-meta text-subtle" data-terminal-worktree="">
															{worktreeLabel}
														</span>
													)}
												</Pressable>
												{hasActions && (
													<div className={ROW_ACTIONS_CLS}>
														{!running && onRestartTerminal && (
															<IconButton
																label={`Restart terminal ${label}`}
																type="button"
																disabled={!connected}
																onClick={() => onRestartTerminal(terminal)}
																data-highlights-restart-terminal={terminal.terminalId}
																{...tip("Restart terminal")}
																size="icon-xs"
															>
																<RotateCw {...uiIcon(14)} />
															</IconButton>
														)}
														{onKillTerminal && (
															<IconButton
																label={running ? `Kill terminal ${label}` : `Remove terminal ${label}`}
																type="button"
																disabled={!connected}
																onClick={() => onKillTerminal(terminal)}
																data-highlights-kill-terminal={terminal.terminalId}
																{...tip(running ? "Kill terminal" : "Remove terminal")}
																className="hover:bg-red/10 hover:text-red"
																size="icon-xs"
															>
																{running ? <Square {...uiIcon(14)} className="shrink-0" /> : <X {...uiIcon(14)} />}
															</IconButton>
														)}
													</div>
												)}
											</li>
										);
									})}
								</ul>
								{renderSeeAll("terminals", terminalsList.length)}
							</HighlightsSection>
						)}

						{hasChatroomsSection && (
							<HighlightsSection
								sectionKey="chatrooms"
								title="Chatrooms"
								{...(chatroomsList.length > 0 ? { count: chatroomsList.length } : {})}
								open={!collapsedSections.chatrooms}
								onOpenChange={(o) => setSectionOpen("chatrooms", o)}
								right={
									<>
										{totalChatroomUnread > 0 && (
											<span
												data-chatrooms-header-unread={totalChatroomUnread}
												className="shrink-0 font-sans text-meta font-medium text-blue tnum"
											>
												{totalChatroomUnread} new
											</span>
										)}
										{chatroomsList.length > 0 && onSelectChatroom && (
											<IconButton
												label="Open Chatrooms"
												type="button"
												onClick={() => onSelectChatroom("")}
												data-highlights-chatrooms-open=""
												{...tip("Open Chatrooms")}
												size="icon-xs"
												className={cn("-mr-1", HIGHLIGHT_REVEAL)}
											>
												<ArrowUpRight {...uiIcon(14)} />
											</IconButton>
										)}
									</>
								}
							>
								{chatroomsList.length === 0 ? (
									<div className="flex h-7 items-center justify-between gap-2 px-2" data-highlights-chatrooms-empty="">
										<span className="truncate font-sans text-meta text-subtle">
											{inspectorChatrooms.loading ? "Loading…" : "No rooms yet"}
										</span>
										{onSelectChatroom && (
											<Button
												variant="ghost"
												size="xs"
												type="button"
												onClick={() => onSelectChatroom("")}
												data-highlights-chatrooms-open=""
												className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-sm px-1.5 font-sans text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-menu-hi hover:text-ink max-sm:h-11"
											>
												<span>Open</span>
												<ArrowUpRight {...uiIcon(14)} />
											</Button>
										)}
									</div>
								) : (
									<ul className="flex flex-col gap-0.5">
										{cap("chatrooms", chatroomsList).map((room) => {
											const cleanRoom = sanitize(room.room.replace(/^#/, ""));
											const cleanSender = room.lastSender ? sanitize(room.lastSender.replace(/^@/, "")) : "";
											const cleanPreview = room.lastPreview ? sanitize(room.lastPreview) : "";
											const unread = room.unread > 0;
											const relTime = typeof room.lastAt === "number" && Number.isFinite(room.lastAt) ? shortAgo(room.lastAt, now) : "";
											const roomKey = threadSelectionKey({ kind: "room", room: room.room.trim().replace(/^#/, "") });
											const hasPreview = unread && Boolean(cleanPreview || relTime);
											const tipText = `#${cleanRoom} — ${room.peerCount} ${room.peerCount === 1 ? "agent" : "agents"}${room.isRep ? ", rep: you" : ""}`;
											return (
												<li key={room.room}>
													<Pressable
														variant="stack"
														type="button"
														onClick={() => {
															if (api) setDrilldown({ kind: "room", room: room.room });
															else onSelectChatroom?.(room.room);
														}}
														data-highlights-chatroom={room.room}
														{...tip(tipText)}
														className={cn(HIGHLIGHT_ROW_STACK_BASE, hasPreview ? "gap-0" : "h-7 gap-1.5")}
													>
														<span className="flex h-7 items-center gap-1.5">
															<span className={HIGHLIGHT_ICON_SLOT}>
																{unread ? (
																	<span className="size-1.5 rounded-full bg-blue-glyph" aria-hidden="true" />
																) : (
																	<Hash {...uiIcon(14)} className="shrink-0 text-subtle" />
																)}
															</span>
															<span className={cn("min-w-0 flex-1 truncate", unread && "font-medium")}>{cleanRoom}</span>
															<span className="flex shrink-0 items-center gap-1.5 font-sans text-meta text-subtle tnum">
																<ThreadDraft threadKey={roomKey} />
																{unread ? (
																	<span data-chatroom-unread={room.unread} className="font-medium text-blue">
																		{room.unread} new
																	</span>
																) : relTime ? (
																	<span>{relTime}</span>
																) : null}
															</span>
														</span>
														{hasPreview && (
															<span className="flex items-center gap-1.5 pb-1 pl-5">
																{cleanPreview && (
																	<span className="min-w-0 flex-1 truncate font-reading text-meta text-muted" data-chatroom-preview="">
																		{cleanSender && <span className="font-mono text-meta text-ink">@{cleanSender}</span>}
																		{cleanSender ? ": " : ""}
																		{cleanPreview}
																	</span>
																)}
																{relTime && <span className="shrink-0 font-sans text-meta text-subtle tnum">{relTime}</span>}
															</span>
														)}
													</Pressable>
												</li>
											);
										})}
									</ul>
								)}
								{renderSeeAll("chatrooms", chatroomsList.length)}
							</HighlightsSection>
						)}

						{hasMemorySection && (
							<HighlightsSection
								sectionKey="memory"
								title="Memory"
								{...(memoryBadgeCount > 0 ? { count: memoryBadgeCount } : {})}
								open={!collapsedSections.memory}
								onOpenChange={(o) => setSectionOpen("memory", o)}
								right={
									<IconButton
										label="Browse memory"
										type="button"
										onClick={() => setDrilldown({ kind: "memory" })}
										data-highlights-memory-browse=""
										{...tip("Browse all memory")}
										size="icon-xs"
										className={cn("-mr-1", HIGHLIGHT_REVEAL)}
									>
										<ArrowUpRight {...uiIcon(14)} />
									</IconButton>
								}
							>
								{memory.recentlyReferred.length === 0 ? (
									<div className="flex h-7 items-center justify-between gap-2 px-2" data-highlights-memory-empty="">
										<span className="truncate font-sans text-meta text-subtle">
											{memory.loading ? "Loading…" : "None referred recently"}
										</span>
										{totalMemoryNotes > 0 && (
											<Pressable
												variant="row"
												type="button"
												onClick={() => setDrilldown({ kind: "memory" })}
												data-highlights-memory-all=""
												className="h-6 w-auto shrink-0 gap-1 rounded-sm px-1.5 font-sans text-meta font-medium text-muted hover:bg-menu-hi hover:text-ink"
											>
												<span>Browse ({totalMemoryNotes})</span>
												<ArrowUpRight {...uiIcon(14)} />
											</Pressable>
										)}
									</div>
								) : (
									<>
										<ul className="flex flex-col gap-0.5">
											{memory.recentlyReferred.slice(0, MAX_MEMORY_OVERVIEW_ROWS).map((item) => {
												const scopeTag = item.scopeKind === "room" ? `#${item.scopeLabel}` : item.scopeLabel;
												const when = item.referredAt > 0 ? shortAgo(item.referredAt, now) : "";
												const tipText = [
													scopeTag,
													item.hook,
													item.tier === "archival" ? "archival" : "",
													item.provenance ? `by ${item.provenance}` : "",
												]
													.filter(Boolean)
													.join(" — ");
												return (
													<li key={item.id}>
														<Pressable
															variant="row"
															type="button"
															onClick={() => setDrilldown({ kind: "memory", noteId: item.id, scopeKey: item.scopeKey })}
															data-highlights-memory={item.id}
															{...tip(tipText)}
															className={HIGHLIGHT_ROW_CLS}
														>
															<span className={HIGHLIGHT_ICON_SLOT}>
																<span
																	aria-hidden="true"
																	className={cn(
																		"size-1.5 shrink-0 rounded-full",
																		item.sessionAction === "saved"
																			? "bg-green-glyph"
																			: item.sessionAction === "read"
																				? "bg-blue-glyph"
																				: "bg-subtle",
																	)}
																/>
															</span>
															<span className="min-w-0 flex-1 truncate">{item.title}</span>
															{item.sessionAction === "saved" ? (
																<span className="shrink-0 font-sans text-meta text-green">saved</span>
															) : item.sessionAction === "read" ? (
																<span className="shrink-0 font-sans text-meta text-subtle">read</span>
															) : when ? (
																<span className="shrink-0 font-sans text-meta text-subtle tnum">{when}</span>
															) : null}
														</Pressable>
													</li>
												);
											})}
										</ul>
										{totalMemoryNotes > Math.min(MAX_MEMORY_OVERVIEW_ROWS, memory.recentlyReferred.length) && (
											<Pressable
												variant="row"
												type="button"
												onClick={() => setDrilldown({ kind: "memory" })}
												data-highlights-memory-all=""
												className="h-7 w-full gap-1.5 rounded-sm px-2 text-meta text-subtle duration-[120ms] select-none hover:bg-menu-hi hover:text-ink"
											>
												<span className={HIGHLIGHT_ICON_SLOT}>
													<ArrowUpRight {...uiIcon(14)} className="shrink-0 text-subtle" />
												</span>
												<span>Browse all ({totalMemoryNotes})</span>
											</Pressable>
										)}
									</>
								)}
							</HighlightsSection>
						)}

						{processList.length > 0 && (
							<HighlightsSection
								sectionKey="processes"
								title="Processes"
								count={processList.length}
								open={!collapsedSections.processes}
								onOpenChange={(o) => setSectionOpen("processes", o)}
							>
								<ul className="flex flex-col gap-0.5">
									{cap("processes", processList).map((proc, index) => {
										const id = strOf(proc, "id", "name") || `proc-${index}`;
										const label = strOf(proc, "name", "command", "label") || id;
										const status = strOf(proc, "status", "state") || "running";
										return (
											<li
												key={id}
												data-highlights-process={id}
												className="flex h-7 items-center gap-1.5 rounded-sm px-2 text-ui text-ink hover:bg-menu-hi"
											>
												<span className={HIGHLIGHT_ICON_SLOT}>
													<Terminal {...uiIcon(14)} className="shrink-0 text-subtle" />
												</span>
												<span className="min-w-0 flex-1 truncate">{label}</span>
												<span className={cn("shrink-0 font-sans text-meta", statusTextTone(status))}>{status}</span>
											</li>
										);
									})}
								</ul>
								{renderSeeAll("processes", processList.length)}
							</HighlightsSection>
						)}

						{filesList.length > 0 && (
							<HighlightsSection
								sectionKey="changes"
								title="Changes"
								count={filesList.length}
								open={!collapsedSections.changes}
								onOpenChange={(o) => setSectionOpen("changes", o)}
								right={
									(totalInsertions > 0 || totalDeletions > 0) && <DiffStatBadges insertions={totalInsertions} deletions={totalDeletions} />
								}
							>
								<ul className="flex flex-col gap-0.5">
									{cap("changes", filesList).map((file) => (
										<li key={file.path}>
											<Pressable
												variant="row"
												type="button"
												onClick={() => onSelectChangedFile?.(file.path)}
												data-highlights-file={file.path}
												{...tip(sanitize(file.path))}
												className={HIGHLIGHT_ROW_CLS}
											>
												<span className={HIGHLIGHT_ICON_SLOT}>
													<FileTypeIcon path={file.path} size={14} />
												</span>
												<span className="min-w-0 flex-1 truncate">{basenameOf(file.path)}</span>
												<QuietDiffStat insertions={file.insertions} deletions={file.deletions} />
											</Pressable>
										</li>
									))}
								</ul>
								{renderSeeAll("changes", filesList.length)}
							</HighlightsSection>
						)}
					</div>
				</>
			)}
		</>
	);

	if (narrow) {
		return (
			<>
				{paneAnchor}
				<Sheet
					open
					onOpenChange={(next) => {
						if (next) return;
						if (drilldown) setDrilldown(null);
						else onClose();
					}}
				>
					<SheetContent
						side="right"
						aria-label="Inspector"
						data-floating-highlights=""
						data-inspector-floating=""
						data-inspector-mode={inspectorMode}
						onKeyDown={handleInspectorKeyDown}
						className="inset-0 h-full w-full max-w-full border-0 p-0 shadow-none"
					>
						{inspectorContent}
					</SheetContent>
				</Sheet>
			</>
		);
	}

	return (
		<>
			{paneAnchor}
			<aside
				ref={asideRef}
				tabIndex={-1}
				aria-label="Inspector"
				data-floating-highlights=""
				data-inspector-floating=""
				data-inspector-mode={inspectorMode}
				onKeyDown={handleInspectorKeyDown}
				className={cn(
					"surface-popover pointer-events-auto absolute top-3 right-3 z-20 flex max-h-[calc(100%-24px)] flex-col overflow-hidden text-ui text-ink outline-none select-none transition-[width] duration-[180ms] motion-reduce:transition-none",
					isDrilledDown ? "w-[min(360px,calc(100%-24px))]" : "w-[288px]",
					className,
				)}
			>
				{inspectorContent}
			</aside>
		</>
	);
}
