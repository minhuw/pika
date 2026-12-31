/** Floating top-right Session Inspector window for `agent-mode` (`docs/specs/DESIGN_SYSTEM.md`). */

import { Brain, ChevronRight, Cpu, GitCompareArrows, Hash, Layers, Plus, RotateCw, Square, Terminal, Users, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AgentFace } from "../../components/AgentFace";
import { uiIcon } from "../../components/icons";
import {
	cn,
	IconButton,
	Pressable,
	PreviewCard,
	PreviewCardContent,
	Sheet,
	SheetContent,
	StatusDot,
	useToast,
} from "../../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../components/ui/collapsible";
import { ApiContext } from "../../lib/api";
import type { LocalDesktopNodeIdentity } from "../chrome/folderPickerWiring";
import { copyText } from "../../lib/clipboard";
import { useMediaQuery } from "../../lib/hooks";
import { tip } from "../chrome/Tooltips";
import { homePath, nodeHasCapability, paneLabel } from "../client/normalize";
import type { NodeView } from "../client";
import {
	type AgentAttachEntry,
	type AgentInfo,
	type AgentOrchestrationCommand,
	type AgentProcessControlResult,
	type AgentStopTaskResult,
	type AgentTelemetrySnapshot,
	type OrchestrationStateSnapshot,
	type OrchestrationWorker,
	type OrchestrationWorkerWorktree,
	PROCESS_CONTROL_DEFAULT_TAIL_BYTES,
	SETUP_ROLE,
	type StopTaskTarget,
	type TerminalInfo,
	sanitize,
} from "../contract";
import { type AgentMutationMeta, stopTaskTargetKey } from "../optimistic-ledger";
import { AgentHoverCardBody, HOVER_CLOSE_MS, HOVER_KEYBOARD_OPEN_MS, HOVER_OPEN_MS, HOVER_SWITCH_MS, type HoverTone } from "./AgentHoverCard";
import { type AgentStreamTarget, useOptionalTargetAgentStream } from "./AgentStreamContext";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import type { AgentChatroomSummary } from "./hud/types";
import {
	DrilldownHeader,
	InspectorChangesDrilldown,
	InspectorChatroomsDrilldown,
	InspectorMemoryDrilldown,
	InspectorProcessDrilldown,
	InspectorRoomDrilldown,
	type InspectorProcessItem,
	type InspectorProcessLogsState,
	canOpenProcessUrlExternally,
	processStatusTone,
	safeProcessUrl,
} from "./InspectorDrilldown";
import { shortAgo, type Placement } from "./inbox";
import { useInspectorChatrooms } from "./inspectorChatrooms";
import { useInspectorMemory } from "./inspectorMemory";
import {
	isFailedOrchestrationStatus,
	isWorkerActiveStatus,
	type OrchestrationSelection,
	parseOrchestrationView,
	type UnifiedCouncil,
	type UnifiedHerderRun,
	type UnifiedOrchestrationView,
	type UnifiedSwarmCard,
} from "./orchestration";
import { WorkingRing } from "./status";

const MAX_SUBAGENT_ROWS = 4;
const NARROW_INSPECTOR_QUERY = "(max-width: 639px)";
const NARROW_INSPECTOR_PANE_PX = 640;
const NARROW_INSPECTOR_DRILLDOWN_PANE_PX = 680;
type CollapsibleSectionKey = "subagents" | "terminals" | "processes";
type InspectorDrilldownState =
	| { kind: "room"; room: string }
	| { kind: "memory"; noteId?: string; scopeKey?: string }
	| { kind: "chatrooms" }
	| { kind: "changes" }
	| { kind: "process"; processId: string; initial?: InspectorProcessItem }
	| { kind: "other-terminals" };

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

export interface FloatingHighlightsDiffStat {
	added?: number;
	removed?: number;
	files?: number;
}

export interface FloatingHighlightsProcessControlClient {
	hasCapability(node: string, capability: string): boolean;
	controlAgentProcess(
		node: string,
		params: { agentId: string; processId: string; action: "stop" | "restart" | "logs"; tailBytes?: number },
	): Promise<AgentProcessControlResult>;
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
	memories?: readonly import("./inspectorMemory").InspectorMemoryItem[];
	onOpenMemory?: (scopeKey?: string) => void;
	swarmActive?: boolean;
	processes?: readonly Record<string, unknown>[];
	changedFiles?: readonly FloatingHighlightsChangedFile[];
	changedFilesTruncated?: boolean;
	worktreeDiffStat?: FloatingHighlightsDiffStat;
	onSelectChangedFile?: (path: string) => void;
	onOpenCodeChanges?: () => void;
	onOpenBoard?: () => void;
	onSelectDescendant?: (selection: OrchestrationSelection) => void;
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onOrchestrationCommand?: (command: AgentOrchestrationCommand) => Promise<void>;
	mutationMeta?: AgentMutationMeta;
	streamTarget?: AgentStreamTarget | null;
	connected?: boolean;
	botControlled?: boolean;
	/** Node + agent identity for capability-gated process control. */
	nodeId?: string;
	agentId?: string;
	nodeName?: string;
	nodeView?: Pick<NodeView, "info" | "link" | "pin">;
	localNodeIdentity?: LocalDesktopNodeIdentity;
	localNode?: boolean;
	nodesClient?: FloatingHighlightsProcessControlClient | null;
	/** Split workspaces mount the card on the outer workspace, so always use the Sheet there instead of measuring one pane. */
	forceSheet?: boolean;
	className?: string;
}

const BLUE_SET = new Set(["running", "working", "active", "doing", "queued", "launching", "deliberating", "in_progress", "starting"]);

const BLOCKED_STATUSES = new Set(["blocked", "waiting", "waiting_input", "waiting_approval"]);
const FAILED_STATUSES = new Set(["failed", "error"]);
const DONE_STATUSES = new Set(["done", "completed", "ok", "passed", "stopped", "dropped", "merged", "cancelled", "canceled"]);
const LIVE_PROCESS_STATUSES = new Set(["starting", "running", "ready", "stopping"]);
const FAILED_PROCESS_STATUSES = new Set(["failed", "error"]);

const ROW_FOCUS_CLS =
	"outline-none focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph";
const HIGHLIGHT_ROW_STACK_BASE = `w-full min-w-0 rounded-sm px-2 text-ui text-ink duration-[120ms] select-none hover:bg-hover ${ROW_FOCUS_CLS}`;
const LEADING_SLOT = "inline-flex size-4 shrink-0 items-center justify-center text-muted";
const HIDE_ON_ROW_HOVER = "[@media(hover:hover)]:group-hover/row:opacity-0 [@media(hover:hover)]:group-focus-within/row:opacity-0";
const ROW_ACTIONS_CLS =
	"absolute inset-y-0 right-1 flex items-center gap-0.5 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within/row:pointer-events-auto [@media(hover:hover)]:group-focus-within/row:opacity-100 [@media(hover:hover)]:group-hover/row:pointer-events-auto [@media(hover:hover)]:group-hover/row:opacity-100";

function strOf(obj: Record<string, unknown>, ...keys: string[]): string {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "string" && v.trim()) return sanitize(v.trim());
	}
	return "";
}

function numOf(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "number" && Number.isFinite(v)) return v;
	}
	return undefined;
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

function HairlineDivider() {
	return <div className="mx-1.5 my-0.5 h-px shrink-0 bg-menu-line" aria-hidden="true" data-highlights-divider="" />;
}

function SettledToggle(props: {
	label: string;
	expanded: boolean;
	onClick: () => void;
	dataAttrName: string;
	ariaLabel: string;
}) {
	return (
		<Pressable
			variant="unstyled"
			type="button"
			aria-expanded={props.expanded}
			aria-label={props.ariaLabel}
			onClick={props.onClick}
			{...{ [props.dataAttrName]: "" }}
			className={cn(
				"inline-flex h-6 shrink-0 items-center gap-0.5 rounded-sm px-1 font-sans text-meta text-muted transition-colors duration-[120ms] select-none hover:bg-hover hover:text-ink",
				ROW_FOCUS_CLS,
			)}
		>
			<span>{props.label}</span>
			<ChevronRight {...uiIcon(14)} className={cn("shrink-0 transition-transform duration-[120ms]", props.expanded && "rotate-90")} />
		</Pressable>
	);
}

function HighlightsSection(props: {
	sectionKey: CollapsibleSectionKey;
	title: string;
	icon: ReactNode;
	count?: string | number;
	open: boolean;
	onOpenChange: (isOpen: boolean) => void;
	right?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="group/sec" data-highlights-section={props.sectionKey}>
			<Collapsible open={props.open} onOpenChange={props.onOpenChange}>
				<div className="group/head flex h-11 items-center gap-2 px-2 sm:h-6">
					<CollapsibleTrigger
						type="button"
						data-highlights-toggle={props.sectionKey}
						className={cn(
							"flex h-11 min-w-0 flex-1 items-center gap-2 rounded-sm text-left transition-colors duration-[120ms] hover:bg-hover sm:h-6",
							ROW_FOCUS_CLS,
						)}
					>
						<span className={LEADING_SLOT}>{props.icon}</span>
						<h3 className="min-w-0 truncate font-sans text-meta font-medium text-ink">{props.title}</h3>
						{" "}
						{props.count !== undefined && <span className="shrink-0 font-sans text-meta font-normal text-muted tnum">{props.count}</span>}
						<ChevronRight
							{...uiIcon(14)}
							className={cn(
								"shrink-0 text-muted transition-transform duration-[120ms]",
								props.open && "rotate-90 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/head:opacity-100 [@media(hover:hover)]:group-focus-within/head:opacity-100",
							)}
						/>
					</CollapsibleTrigger>
					{props.right && <div className="flex shrink-0 items-center gap-1.5">{props.right}</div>}
				</div>
				<CollapsiblePanel className="my-0 py-0">
					<div className="mt-0.5 flex flex-col gap-0.5 pl-4">{props.children}</div>
				</CollapsiblePanel>
			</Collapsible>
		</section>
	);
}

function SummaryRow(props: {
	summary: string;
	icon: ReactNode;
	label: string;
	count?: ReactNode;
	extra?: ReactNode;
	onClick?: () => void;
	disabled?: boolean;
	tipText?: string;
	ariaExpanded?: boolean;
	dataAttrs?: Record<string, string | undefined>;
}) {
	return (
		<Pressable
			variant="row"
			type="button"
			onClick={props.onClick}
			disabled={props.disabled}
			aria-expanded={props.ariaExpanded}
			data-highlights-summary={props.summary}
			{...(props.dataAttrs ?? {})}
			{...(props.tipText ? tip(props.tipText) : {})}
			className={cn(
				"group/row relative h-7 w-full gap-2 rounded-sm px-2 text-ui text-ink duration-[120ms] select-none hover:bg-hover",
				ROW_FOCUS_CLS,
			)}
		>
			<span className={LEADING_SLOT}>{props.icon}</span>
			<span className="min-w-0 flex-1 truncate">{props.label}</span>
			{" "}
			{props.count !== undefined && (
				<span className="shrink-0 font-sans text-meta text-muted group-hover/row:text-ink tnum">{props.count}</span>
			)}
			{" "}
			{props.extra}
			<ChevronRight {...uiIcon(14)} className="shrink-0 text-muted" />
		</Pressable>
	);
}

type SubagentKind = "card" | "worker" | "herder" | "council";

interface SubagentRow {
	key: string;
	kind: SubagentKind;
	id: string;
	title: string;
	status: string;
	active: boolean;
	blocked: boolean;
	failed: boolean;
	done: boolean;
	model?: string;
	activeTool?: string;
	worktree?: OrchestrationWorkerWorktree;
	error?: string;
	ageAt?: number;
	stopTarget?: StopTaskTarget;
	stoppable: boolean;
	selection: OrchestrationSelection;
	worker?: OrchestrationWorker;
	card?: UnifiedSwarmCard;
	run?: UnifiedHerderRun;
	council?: UnifiedCouncil;
}

function subagentRank(row: SubagentRow): number {
	if (row.blocked) return 0;
	if (row.failed) return 1;
	if (row.active) return 2;
	if (row.done) return 4;
	return 3;
}

function buildSubagentRows(orchView: UnifiedOrchestrationView): SubagentRow[] {
	const rows: SubagentRow[] = [];
	const seenWorkers = new Set<string>();
	const seenKeys = new Set<string>();

	for (const card of orchView.cards) {
		const worker = card.worker;
		const dedupeWorkerId = worker?.id ?? card.workerId;
		if (!worker && !card.workerId) continue;
		if (dedupeWorkerId) {
			if (seenWorkers.has(dedupeWorkerId)) continue;
			seenWorkers.add(dedupeWorkerId);
		}
		const key = dedupeWorkerId ? `worker:${dedupeWorkerId}` : `card:${card.id}`;
		if (seenKeys.has(key)) continue;
		seenKeys.add(key);
		const status = card.status === "blocked" ? "blocked" : card.status === "failed" ? "failed" : (worker?.status ?? card.status);
		const blocked = card.status === "blocked" || BLOCKED_STATUSES.has(status.toLowerCase());
		const failed = card.status === "failed" || FAILED_STATUSES.has(status.toLowerCase());
		const done =
			!blocked && !failed && (card.status === "done" || card.status === "dropped" || DONE_STATUSES.has(status.toLowerCase()));
		const workerActive = Boolean(worker && isWorkerActiveStatus(worker.status));
		const active =
			!done &&
			!failed &&
			!blocked &&
			(card.status === "todo" || card.status === "doing" || workerActive || BLUE_SET.has(status.toLowerCase()));
		const ageAt = worker?.updatedAt ?? worker?.finishedAt ?? worker?.startedAt ?? card.updatedAt;
		const stopTarget: StopTaskTarget | undefined = worker && workerActive ? { kind: "worker", workerId: worker.id } : undefined;
		rows.push({
			key,
			kind: "card",
			id: card.id,
			title: card.title,
			status,
			active: active || workerActive,
			blocked,
			failed,
			done,
			...(worker?.model ? { model: worker.model } : {}),
			...(worker?.activeTool ? { activeTool: worker.activeTool } : {}),
			...(worker?.worktree ? { worktree: worker.worktree } : {}),
			...(worker?.error ? { error: worker.error } : {}),
			...(ageAt ? { ageAt } : {}),
			...(stopTarget ? { stopTarget, stoppable: true } : { stoppable: false }),
			selection: { kind: "swarm_card", card, ...(worker ? { worker } : {}) },
			...(worker ? { worker } : {}),
			card,
		});
	}

	for (const run of orchView.herderRuns) {
		const key = `herder:${run.runId}`;
		if (seenKeys.has(key)) continue;
		seenKeys.add(key);
		const linked = run.steps.map((s) => s.worker).find(Boolean) ?? orchView.allWorkers.find((w) => w.runId === run.runId);
		const status = run.status;
		const blocked = BLOCKED_STATUSES.has(status.toLowerCase());
		const failed = isFailedOrchestrationStatus(status);
		const active = run.running || BLUE_SET.has(status.toLowerCase());
		const done = !active && !blocked && !failed && DONE_STATUSES.has(status.toLowerCase());
		const ageAt = linked?.updatedAt ?? linked?.finishedAt ?? linked?.startedAt;
		const stopTarget: StopTaskTarget | undefined = run.running
			? run.launchActive
				? { kind: "herder_launch", runId: run.runId }
				: { kind: "herder_run", runId: run.runId }
			: undefined;
		rows.push({
			key,
			kind: "herder",
			id: run.runId,
			title: run.title,
			status,
			active,
			blocked,
			failed,
			done,
			...(linked?.model ? { model: linked.model } : {}),
			...(linked?.activeTool ? { activeTool: linked.activeTool } : {}),
			...(linked?.worktree ? { worktree: linked.worktree } : {}),
			...(linked?.error ? { error: linked.error } : {}),
			...(ageAt ? { ageAt } : {}),
			...(stopTarget ? { stopTarget, stoppable: true } : { stoppable: false }),
			selection: { kind: "herder_run", run },
			run,
		});
	}

	for (const worker of orchView.standaloneWorkers) {
		if (seenWorkers.has(worker.id)) continue;
		seenWorkers.add(worker.id);
		const key = `worker:${worker.id}`;
		if (seenKeys.has(key)) continue;
		seenKeys.add(key);
		const status = worker.status;
		const blocked = BLOCKED_STATUSES.has(status.toLowerCase());
		const failed = FAILED_STATUSES.has(status.toLowerCase());
		const done = !blocked && !failed && DONE_STATUSES.has(status.toLowerCase());
		const active = worker.active || BLUE_SET.has(status.toLowerCase());
		const ageAt = worker.updatedAt ?? worker.finishedAt ?? worker.startedAt;
		const stopTarget: StopTaskTarget | undefined = worker.active ? { kind: "worker", workerId: worker.id } : undefined;
		rows.push({
			key,
			kind: "worker",
			id: worker.id,
			title: worker.label,
			status,
			active,
			blocked,
			failed,
			done,
			...(worker.model ? { model: worker.model } : {}),
			...(worker.activeTool ? { activeTool: worker.activeTool } : {}),
			...(worker.worktree ? { worktree: worker.worktree } : {}),
			...(worker.error ? { error: worker.error } : {}),
			...(ageAt ? { ageAt } : {}),
			...(stopTarget ? { stopTarget, stoppable: true } : { stoppable: false }),
			selection: { kind: "worker", worker },
			worker,
		});
	}

	for (const council of orchView.councils) {
		const key = `council:${council.councilId}`;
		if (seenKeys.has(key)) continue;
		seenKeys.add(key);
		const linked =
			council.advisors.map((a) => a.worker).find(Boolean) ?? orchView.allWorkers.find((w) => w.councilId === council.councilId);
		const status = council.status;
		const blocked = BLOCKED_STATUSES.has(status.toLowerCase());
		const failed = isFailedOrchestrationStatus(status);
		const active = council.running || BLUE_SET.has(status.toLowerCase());
		const done = !active && !blocked && !failed && DONE_STATUSES.has(status.toLowerCase());
		const ageAt = linked?.updatedAt ?? linked?.finishedAt ?? linked?.startedAt;
		const stopTarget: StopTaskTarget | undefined = council.running
			? { kind: "council", councilId: council.councilId }
			: undefined;
		const model = council.advisors.find((a) => a.model)?.model ?? linked?.model;
		rows.push({
			key,
			kind: "council",
			id: council.councilId,
			title: council.title,
			status,
			active,
			blocked,
			failed,
			done,
			...(model ? { model } : {}),
			...(linked?.activeTool ? { activeTool: linked.activeTool } : {}),
			...(linked?.worktree ? { worktree: linked.worktree } : {}),
			...(linked?.error ? { error: linked.error } : {}),
			...(ageAt ? { ageAt } : {}),
			...(stopTarget ? { stopTarget, stoppable: true } : { stoppable: false }),
			selection: { kind: "council", council },
			council,
		});
	}

	return rows.sort((a, b) => subagentRank(a) - subagentRank(b));
}

function syntheticSubagent(
	row: SubagentRow,
	now: number,
): { agent: AgentInfo; placement: Placement; stateLabel: string; stateTone: HoverTone } {
	const ageAt = row.ageAt ?? now;
	const basePlacement: Placement = { section: "working", since: ageAt, changedAt: ageAt, held: false, stale: false };
	const statusLower = row.status.toLowerCase();
	const activeTool = row.activeTool ?? "";
	const editTool = /(?:^|[^a-z])(edit|write|patch|apply|replace|create)(?:$|[^a-z])/i.test(activeTool);
	const recentKind = editTool ? "edit" : "run";

	let placement: Placement = basePlacement;
	let runState: AgentInfo["runState"] = "running";
	let stateLabel = "Working";
	let stateTone: HoverTone = "blue";
	let telemetry: AgentTelemetrySnapshot | undefined;

	if (row.failed) {
		placement = { ...basePlacement, section: "failed" };
		runState = "interrupted";
		stateLabel = "Failed";
		stateTone = "red";
	} else if (row.done) {
		placement = { ...basePlacement, section: "done" };
		runState = "idle";
		stateLabel = "Done";
		stateTone = "green";
	} else if (row.blocked) {
		placement = { ...basePlacement, section: "working", stale: true };
		runState = "running";
		stateLabel = "Blocked";
		stateTone = "muted";
	} else if (statusLower === "queued" || statusLower === "todo") {
		runState = "queued";
		stateLabel = "Queued";
		stateTone = "muted";
	} else if (activeTool) {
		const genericTool = /^(?:edit|write|patch|run|bash|shell|exec|read|grep|glob|tool|command|test)$/i.test(activeTool);
		telemetry = { recent: [{ kind: recentKind, ...(genericTool ? {} : { what: activeTool }), at: now, live: true }] };
		stateLabel = editTool ? "Editing" : "Running";
		stateTone = "blue";
	} else if (row.active) {
		stateLabel = "Working";
		stateTone = "blue";
	} else {
		placement = { ...basePlacement, section: "done" };
		runState = "idle";
		stateLabel = "Done";
		stateTone = "green";
	}

	const agent: AgentInfo = {
		agentId: row.worker?.id ?? row.id,
		sessionId: row.worker?.sessionId ?? row.id,
		rootSessionId: row.worker?.sessionId ?? row.id,
		name: row.title,
		cwd: "",
		runState,
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		...(row.model ? { model: row.model } : {}),
		...(row.worktree?.path ? { worktreePath: row.worktree.path } : {}),
		...(row.failed ? { failedTurn: { turn: 1, reason: row.error ?? "Subagent failed" } } : {}),
		...(telemetry ? { telemetry } : {}),
	};
	return { agent, placement, stateLabel, stateTone };
}

function parseProcessRow(raw: Record<string, unknown>, index: number): InspectorProcessItem {
	const id = strOf(raw, "id", "name") || `proc-${index}`;
	const name = strOf(raw, "name", "command", "label") || id;
	const status = (strOf(raw, "status", "state") || "running").toLowerCase();
	const urls = Array.isArray(raw.urls)
		? raw.urls
				.map((u) => (typeof u === "string" ? safeProcessUrl(u) : undefined))
				.filter((u): u is string => Boolean(u))
		: [];
	const startedAt = numOf(raw, "startedAt");
	const endedAt = numOf(raw, "endedAt");
	const pid = numOf(raw, "pid");
	const exitCode = raw.exitCode === null ? null : numOf(raw, "exitCode");
	const signalRaw = raw.signal;
	const signal = typeof signalRaw === "string" ? sanitize(signalRaw) : signalRaw === null ? null : undefined;
	const restarts = numOf(raw, "restarts");
	const logBytes = numOf(raw, "logBytes");
	const command = strOf(raw, "command");
	const cwd = strOf(raw, "cwd");
	const kind = raw.kind === "task" ? "task" : raw.kind === "service" ? "service" : undefined;
	return {
		id,
		name,
		status,
		urls,
		...(command ? { command } : {}),
		...(cwd ? { cwd } : {}),
		...(kind ? { kind } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
		...(endedAt !== undefined ? { endedAt } : {}),
		...(exitCode !== undefined ? { exitCode } : {}),
		...(signal !== undefined ? { signal } : {}),
		...(pid !== undefined ? { pid } : {}),
		...(restarts !== undefined ? { restarts } : {}),
		...(logBytes !== undefined ? { logBytes } : {}),
	};
}

function processRawSig(raw: Record<string, unknown>): string {
	return [
		strOf(raw, "status", "state"),
		String(numOf(raw, "pid") ?? ""),
		String(numOf(raw, "restarts") ?? ""),
		String(numOf(raw, "startedAt") ?? ""),
	].join("|");
}

function isLiveProcess(proc: InspectorProcessItem): boolean {
	return LIVE_PROCESS_STATUSES.has(proc.status.trim().toLowerCase());
}

function isUnexpectedProcessExit(proc: InspectorProcessItem): boolean {
	const lower = proc.status.trim().toLowerCase();
	if (FAILED_PROCESS_STATUSES.has(lower)) return true;
	if (lower !== "exited") return false;
	if (typeof proc.exitCode === "number") return proc.exitCode !== 0;
	return Boolean(proc.signal);
}

function processRightMeta(proc: InspectorProcessItem, now: number): { text: string; tone: "red" | "muted" } {
	const lower = proc.status.trim().toLowerCase();
	if (FAILED_PROCESS_STATUSES.has(lower)) return { text: "failed", tone: "red" };
	if (lower === "exited") {
		if (typeof proc.exitCode === "number" && proc.exitCode !== 0) return { text: `exit ${proc.exitCode}`, tone: "red" };
		if (proc.exitCode == null && proc.signal) return { text: "failed", tone: "red" };
	}
	if (lower === "starting" || lower === "stopping") return { text: lower, tone: "muted" };
	if (typeof proc.startedAt === "number" && Number.isFinite(proc.startedAt) && proc.startedAt > 0) {
		return { text: shortAgo(proc.startedAt, now), tone: "muted" };
	}
	return { text: lower, tone: "muted" };
}

function processPortOf(url: string | undefined): string | undefined {
	const safe = safeProcessUrl(url);
	if (!safe) return undefined;
	try {
		const parsed = new URL(safe);
		const port = parsed.port || (parsed.protocol === "https:" ? "443" : parsed.protocol === "http:" ? "80" : "");
		return port ? `:${port}` : undefined;
	} catch {
		return undefined;
	}
}

function isLocalNodeTarget(
	nodeView: Pick<NodeView, "info" | "link" | "pin"> | undefined,
	identity: LocalDesktopNodeIdentity | undefined,
): boolean {
	if (!identity) return false;
	const linkFp = nodeView?.link.kind === "ready" ? nodeView.link.nodeFingerprint : undefined;
	const targetFp = (linkFp ?? nodeView?.pin?.fingerprint)?.trim().toLowerCase();
	const idFp = identity.fingerprint?.trim().toLowerCase();
	if (idFp && targetFp) return idFp === targetFp;
	const targetKey = nodeView?.info.publicKey?.trim();
	const idKey = identity.publicKey?.trim();
	if (idKey && targetKey) return idKey === targetKey;
	return false;
}

function stopTargetAttrs(target: StopTaskTarget): Record<string, string | undefined> {
	switch (target.kind) {
		case "worker":
			return { "data-highlights-stop-worker": target.workerId };
		case "herder_launch":
		case "herder_run":
			return { "data-highlights-stop-herder": target.runId };
		case "council":
			return { "data-highlights-stop-council": target.councilId };
		default:
			return {};
	}
}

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
	processes: propProcesses,
	changedFiles,
	changedFilesTruncated = false,
	worktreeDiffStat,
	onSelectChangedFile,
	onOpenCodeChanges,
	onOpenBoard,
	onSelectDescendant,
	onStopTask,
	onOrchestrationCommand,
	mutationMeta,
	streamTarget,
	connected = true,
	botControlled = false,
	nodeId,
	agentId,
	nodeName,
	nodeView,
	localNodeIdentity,
	localNode,
	nodesClient,
	forceSheet = false,
	className,
}: FloatingHighlightsCardProps) {
	const api = useContext(ApiContext);
	const toast = useToast();
	const hudCtx = useHudTelemetry();
	const narrowViewport = useMediaQuery(NARROW_INSPECTOR_QUERY);
	const paneAnchorRef = useRef<HTMLSpanElement>(null);
	const asideRef = useRef<HTMLElement | null>(null);
	const restoreFocusRef = useRef<HTMLElement | null>(null);
	const floatingOpenRef = useRef(false);
	const drilldownRef = useRef<InspectorDrilldownState | null>(null);
	const [paneWidth, setPaneWidth] = useState(() => (typeof window === "undefined" ? 1024 : window.innerWidth));
	const stream = useOptionalTargetAgentStream(open, streamTarget);
	const [collapsedSections, setCollapsedSections] = useState<Partial<Record<CollapsibleSectionKey, boolean>>>({});
	const [doneSubagentsExpanded, setDoneSubagentsExpanded] = useState(false);
	const [subagentsExpanded, setSubagentsExpanded] = useState(false);
	const [finishedProcessesOpen, setFinishedProcessesOpen] = useState(false);
	const [drilldownStack, setDrilldownStack] = useState<InspectorDrilldownState[]>([]);
	const [localStopping, setLocalStopping] = useState<ReadonlySet<string>>(() => new Set());
	const [processPending, setProcessPending] = useState<
		Readonly<Record<string, { stop?: boolean; restart?: boolean; logs?: boolean } | undefined>>
	>({});
	const [processLogs, setProcessLogs] = useState<Readonly<Record<string, InspectorProcessLogsState | undefined>>>({});
	const [processOverrides, setProcessOverrides] = useState<
		Readonly<Record<string, { item: InspectorProcessItem; rawSig: string } | undefined>>
	>({});
	const latestProcessScopeRef = useRef({ agentId, nodeId });
	latestProcessScopeRef.current = { agentId, nodeId };
	const processFetchSeqRef = useRef<Record<string, number>>({});

	const drilldown = drilldownStack.at(-1) ?? null;
	const pushDrilldown = (next: InspectorDrilldownState) => setDrilldownStack((cur) => [...cur, next]);
	const popDrilldown = () => setDrilldownStack((cur) => cur.slice(0, -1));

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
		if (!open) {
			setDrilldownStack([]);
			setDoneSubagentsExpanded(false);
			setSubagentsExpanded(false);
			setFinishedProcessesOpen(false);
		}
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
		setDrilldownStack([]);
		setProcessPending({});
		setProcessLogs({});
		setProcessOverrides({});
	}, [targetAgentId, agentId, nodeId]);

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
	const canNewTerminal = Boolean(onNewTerminal) && connected;

	/** Selecting a descendant swaps the single right slot to the detail view; parents unmount this overview window and any mobile Sheet. */
	const selectDescendant = (selection: OrchestrationSelection) => onSelectDescendant?.(selection);

	const handleStopTaskClick = (target: StopTaskTarget) => {
		if (!canStop || botControlled || !connected) return;
		const key = stopTaskTargetKey(target);
		if (mutationMeta?.stoppingTasks.has(key) || localStopping.has(key)) return;
		setStopping(key, true);
		const promise = onStopTask ? onStopTask(target) : onOrchestrationCommand!(stopTargetToCommand(target));
		void Promise.resolve(promise).finally(() => setStopping(key, false));
	};

	const resolvedOrchState = stream?.orchestrationState ?? propOrchestrationState;
	const orchView = useMemo(() => parseOrchestrationView(resolvedOrchState, { swarmActive }), [resolvedOrchState, swarmActive]);
	const now = Date.now();
	const subagentRows = useMemo(() => buildSubagentRows(orchView), [orchView]);
	const liveSubagentRows = subagentRows.filter((row) => !row.done);
	const doneSubagentRows = subagentRows.filter((row) => row.done);
	const hasSubagentItems = subagentRows.length > 0;
	const settledOnlySubagents = liveSubagentRows.length === 0 && doneSubagentRows.length > 0;

	const rawProcessRows = (stream?.hasProcesses ? stream.processes : propProcesses) ?? [];
	const parsedProcesses = rawProcessRows.map((raw, index) => parseProcessRow(raw, index));
	const rawSigById = new Map<string, string>();
	for (let index = 0; index < rawProcessRows.length; index += 1) {
		const raw = rawProcessRows[index]!;
		const id = strOf(raw, "id", "name") || `proc-${index}`;
		rawSigById.set(id, processRawSig(raw));
	}
	const processList: InspectorProcessItem[] = parsedProcesses.map((proc) => {
		const override = processOverrides[proc.id];
		const rawSig = rawSigById.get(proc.id) ?? "";
		return override && override.rawSig === rawSig ? override.item : proc;
	});
	const visibleProcesses = processList
		.filter((proc) => isLiveProcess(proc) || isUnexpectedProcessExit(proc))
		.sort((a, b) => Number(!isLiveProcess(a)) - Number(!isLiveProcess(b)));
	const finishedProcesses = processList.filter((proc) => !isLiveProcess(proc) && !isUnexpectedProcessExit(proc));

	const processControlSupported =
		Boolean(nodeId) &&
		(nodeHasCapability(nodeView, "process-control") ||
			Boolean(nodesClient && typeof nodesClient.hasCapability === "function" && nodesClient.hasCapability(nodeId!, "process-control")));
	const canControlProcesses = processControlSupported && Boolean(nodesClient && nodeId && agentId);
	const localIsCurrentNode = localNode ?? isLocalNodeTarget(nodeView, localNodeIdentity);

	const handleOpenUrl = (url: string) => {
		const safe = safeProcessUrl(url);
		if (!safe) return;
		if (localIsCurrentNode && canOpenProcessUrlExternally(safe)) {
			window.open(safe, "_blank", "noopener,noreferrer");
			return;
		}
		void copyText(safe).then((ok) => {
			toast.show(ok ? `Copied ${safe}` : `Could not copy ${safe}`);
		});
	};

	const runProcessAction = async (processId: string, action: "stop" | "restart" | "logs"): Promise<void> => {
		if (!canControlProcesses || !nodesClient || !nodeId || !agentId || !connected) return;
		if (botControlled && action !== "logs") return;
		const pendingNow = processPending[processId];
		if (action === "logs") {
			if (pendingNow?.logs) return;
		} else if (pendingNow?.stop || pendingNow?.restart || pendingNow?.logs) {
			return;
		}
		const scopeKey = `${agentId}\u0000${processId}\u0000${action}`;
		const fetchSeq = (processFetchSeqRef.current[scopeKey] ?? 0) + 1;
		processFetchSeqRef.current[scopeKey] = fetchSeq;
		const capturedAgentId = agentId;
		const capturedNodeId = nodeId;
		const isCurrent = () =>
			latestProcessScopeRef.current.agentId === capturedAgentId &&
			latestProcessScopeRef.current.nodeId === capturedNodeId &&
			processFetchSeqRef.current[scopeKey] === fetchSeq;
		setProcessPending((prev) => ({
			...prev,
			[processId]: { ...(prev[processId] ?? {}), [action]: true },
		}));
		if (action === "logs") {
			setProcessLogs((prev) => ({
				...prev,
				[processId]: { ...(prev[processId] ?? {}), loading: true, error: undefined },
			}));
		}
		try {
			const result = await nodesClient.controlAgentProcess(capturedNodeId, {
				agentId: capturedAgentId,
				processId,
				action,
				...(action === "logs" ? { tailBytes: PROCESS_CONTROL_DEFAULT_TAIL_BYTES } : {}),
			});
			if (!isCurrent()) return;
			if (result.process) {
				const item = parseProcessRow(result.process as unknown as Record<string, unknown>, 0);
				const rawSig = rawSigById.get(processId) ?? "";
				setProcessOverrides((prev) => ({ ...prev, [processId]: { item, rawSig } }));
			}
			if (action === "logs") {
				setProcessLogs((prev) => ({
					...prev,
					[processId]: {
						text: result.logs ?? "",
						truncated: Boolean(result.truncated),
						loading: false,
					},
				}));
			}
		} catch (cause) {
			if (!isCurrent()) return;
			const message = cause instanceof Error ? cause.message : String(cause);
			if (action === "logs") {
				setProcessLogs((prev) => ({
					...prev,
					[processId]: { ...(prev[processId] ?? {}), loading: false, error: message },
				}));
			} else {
				toast.show(message);
			}
		} finally {
			if (isCurrent()) {
				setProcessPending((prev) => {
					const cur = prev[processId];
					if (!cur?.[action]) return prev;
					const next = { ...cur };
					delete next[action];
					const out = { ...prev };
					if (next.stop || next.restart || next.logs) out[processId] = next;
					else delete out[processId];
					return out;
				});
			}
		}
	};

	const openProcessDrilldown = (proc: InspectorProcessItem) => {
		if (!canControlProcesses || !connected) return;
		hideSubagentHover(0);
		setDrilldownStack([{ kind: "process", processId: proc.id, initial: proc }]);
		if (!processPending[proc.id]?.logs) void runProcessAction(proc.id, "logs");
	};

	const terminalsList = terminals ?? [];
	const currentWorktreeTerminals = terminalsList
		.filter((item) => item.inCurrentWorktree !== false)
		.slice()
		.sort((a, b) => Number(a.terminal.exited !== undefined) - Number(b.terminal.exited !== undefined));
	const otherWorktreeTerminals = terminalsList.filter((item) => item.inCurrentWorktree === false);

	const onSelectChatroom = propOnSelectChatroom ?? hudCtx?.onSelectChatroom;
	const onOpenMemory = propOnOpenMemory ?? hudCtx?.onOpenMemory;
	const totalChatroomUnread = chatroomsList.reduce((acc, r) => acc + (r.unread > 0 ? r.unread : 0), 0);
	const memorySessionCount = memory.sessionCount;
	const filesList = changedFiles ?? [];
	const boardCards = orchView.cards;
	const boardDone = boardCards.filter((card) => card.status === "done").length;

	const setSectionOpen = (key: CollapsibleSectionKey, isOpen: boolean) => setCollapsedSections((cur) => ({ ...cur, [key]: !isOpen }));

	const visibleSubagentRows = subagentsExpanded ? liveSubagentRows : liveSubagentRows.slice(0, MAX_SUBAGENT_ROWS);
	const hiddenLiveSubagentCount = Math.max(0, liveSubagentRows.length - MAX_SUBAGENT_ROWS);

	// --- Subagent passive K2 hover card (zero RPCs on hover) ---------------------------------------------------
	const [subagentHover, setSubagentHover] = useState<{ key: string; anchor: { x: number; y: number }; instant: boolean } | undefined>(
		undefined,
	);
	const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const hoverWarmUntilRef = useRef(0);
	const hoverOpenKeyRef = useRef<string | undefined>(undefined);
	const hoveredRowRef = useRef<SubagentRow | undefined>(undefined);
	const hoveredRow = subagentHover ? (subagentRows.find((row) => row.key === subagentHover.key) ?? hoveredRowRef.current) : undefined;

	const clearHoverTimer = () => {
		if (hoverTimerRef.current !== undefined) {
			clearTimeout(hoverTimerRef.current);
			hoverTimerRef.current = undefined;
		}
	};
	const hideSubagentHover = (delay = HOVER_CLOSE_MS) => {
		clearHoverTimer();
		if (hoverOpenKeyRef.current !== undefined) hoverWarmUntilRef.current = Date.now() + 300;
		hoverOpenKeyRef.current = undefined;
		if (delay <= 0) {
			hoveredRowRef.current = undefined;
			setSubagentHover(undefined);
			return;
		}
		hoverTimerRef.current = setTimeout(() => {
			hoverTimerRef.current = undefined;
			hoveredRowRef.current = undefined;
			setSubagentHover(undefined);
		}, delay);
	};
	const showSubagentHover = (row: SubagentRow, element: HTMLElement, instant: boolean) => {
		const rect = element.getBoundingClientRect();
		hoverOpenKeyRef.current = row.key;
		hoveredRowRef.current = row;
		setSubagentHover({
			key: row.key,
			anchor: { x: rect.left, y: Math.max(0, rect.top + rect.height / 2 - 29) },
			instant,
		});
	};
	const scheduleSubagentHover = (row: SubagentRow, element: HTMLElement) => {
		clearHoverTimer();
		if (hoverOpenKeyRef.current === row.key) return;
		const wasShown = hoverOpenKeyRef.current !== undefined;
		const warm = Date.now() < hoverWarmUntilRef.current;
		const delay = wasShown || warm ? HOVER_SWITCH_MS : HOVER_OPEN_MS;
		hoverTimerRef.current = setTimeout(() => {
			hoverTimerRef.current = undefined;
			showSubagentHover(row, element, wasShown || warm);
		}, delay);
	};
	const scheduleSubagentFocusHover = (row: SubagentRow, element: HTMLElement) => {
		clearHoverTimer();
		if (hoverOpenKeyRef.current === row.key) return;
		hoverTimerRef.current = setTimeout(() => {
			hoverTimerRef.current = undefined;
			showSubagentHover(row, element, false);
		}, HOVER_KEYBOARD_OPEN_MS);
	};
	useEffect(
		() => () => {
			clearHoverTimer();
		},
		[],
	);
	useEffect(() => {
		if (drilldown || !open) hideSubagentHover(0);
	}, [drilldown, open]);

	const virtualHoverAnchor = useMemo(
		() =>
			subagentHover
				? {
						getBoundingClientRect: () => DOMRect.fromRect({ x: subagentHover.anchor.x, y: subagentHover.anchor.y, width: 0, height: 0 }),
					}
				: undefined,
		[subagentHover],
	);

	const renderSubagentRow = (row: SubagentRow) => {
		const synth = syntheticSubagent(row, now);
		const stopTarget = row.stopTarget;
		const showStop = Boolean(stopTarget && canStop && row.stoppable);
		const stopping = stopTarget ? isStoppingTarget(stopTarget) : false;
		const stopDisabled = !connected || botControlled || stopping;
		const stopLabel = stopping
			? "Stopping…"
			: stopTarget?.kind === "council"
				? "Stop council"
				: stopTarget?.kind === "herder_launch"
					? "Stop Herder launch"
					: stopTarget?.kind === "herder_run"
						? "Stop Herder run"
						: "Stop subagent";
		const stopTip = stopping
			? "Stopping…"
			: botControlled
				? "Take over the agent to stop subagents"
				: !connected
					? "Reconnect to stop subagents"
					: stopTarget?.kind === "herder_run"
						? "Abort Herder run"
						: stopLabel;
		return (
			<li
				key={row.key}
				data-highlights-subagent={row.worker?.id ?? (row.kind === "worker" ? row.id : undefined)}
				data-highlights-worker={row.worker?.id}
				data-highlights-swarm-card={row.kind === "card" ? row.id : undefined}
				data-highlights-herder={row.kind === "herder" ? row.id : undefined}
				data-highlights-council={row.kind === "council" ? row.id : undefined}
				data-subagent-depth={row.worker && "depth" in row.worker ? (row.worker as { depth?: number }).depth : undefined}
				data-inspector-subagent-row={row.key}
				className={cn(
					"group/row relative rounded-sm transition-colors duration-[120ms]",
					showStop && "[@media(hover:none)]:pr-8",
				)}
				onPointerEnter={(event) => {
					if (event.pointerType === "touch" || event.buttons !== 0) return;
					scheduleSubagentHover(row, event.currentTarget);
				}}
				onPointerLeave={() => {
					hideSubagentHover();
				}}
				onFocus={(event) => {
					if (event.target instanceof HTMLElement && event.target.matches("button")) scheduleSubagentFocusHover(row, event.currentTarget);
				}}
				onBlur={(event) => {
					if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
					hideSubagentHover();
				}}
			>
				<Pressable
					variant="row"
					type="button"
					onClick={() => selectDescendant(row.selection)}
					aria-label={`${row.title} — ${synth.stateLabel}`}
					data-highlights-subagent-button={row.key}
					className={cn(
						"flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-ui text-ink duration-[120ms] select-none hover:bg-hover",
						ROW_FOCUS_CLS,
					)}
				>
					<AgentFace
						agent={synth.agent}
						placement={synth.placement}
						node={nodeId}
						size={24}
						packOverride="model"
						identityKey={row.key}
					/>
					<span
						className={cn(
							"min-w-0 flex-1 truncate text-ui",
							row.done ? "text-muted group-hover/row:text-ink" : "text-ink",
						)}
					>
						{row.title}
					</span>
					{showStop && <span aria-hidden="true" className="inline-flex size-6 shrink-0" />}
				</Pressable>
				{showStop && stopTarget && (
					<div className={ROW_ACTIONS_CLS}>
						<IconButton
							label={stopLabel}
							type="button"
							disabled={stopDisabled}
							aria-busy={stopping || undefined}
							onClick={() => handleStopTaskClick(stopTarget)}
							data-stop-task={stopTarget.kind}
							data-stop-task-pending={stopping ? "true" : undefined}
							{...stopTargetAttrs(stopTarget)}
							{...tip(stopTip)}
							size="icon-xs"
							className="hover:bg-red/10 hover:text-red"
						>
							{stopping ? <WorkingRing size={14} /> : <Square {...uiIcon(14)} className="shrink-0" />}
						</IconButton>
					</div>
				)}
			</li>
		);
	};

	const renderTerminalRow = (item: FloatingHighlightsTerminalItem, showWorktree = false) => {
		const { terminal, worktreeLabel, active } = item;
		const running = terminal.exited === undefined;
		const exitCode = terminal.exited?.code;
		const exitSignal = terminal.exited?.signal;
		const exitFailed = !running && (exitCode !== 0 || Boolean(exitSignal));
		const label = paneLabel(terminal);
		const shortCwd = homePath(sanitize(terminal.cwd), home);
		const statusLabel = running ? shortAgo(terminal.createdAt, now) : exitSignal ? exitSignal : `exit ${exitCode ?? 0}`;
		const actionCount = Number(!running && Boolean(onRestartTerminal)) + Number(Boolean(onKillTerminal));
		const hasActions = actionCount > 0;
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
				className={cn(
					"group/row relative rounded-sm transition-colors duration-[120ms]",
					active && "bg-soft",
					hasActions && (actionCount > 1 ? "[@media(hover:none)]:pr-14" : "[@media(hover:none)]:pr-8"),
				)}
			>
				<Pressable
					variant="stack"
					type="button"
					onClick={() => onSelectTerminal?.(terminal.terminalId)}
					aria-current={active ? "true" : undefined}
					data-highlights-terminal={terminal.terminalId}
					{...tip(tipParts)}
					className={cn(HIGHLIGHT_ROW_STACK_BASE, showWorktree && worktreeLabel ? "gap-0" : "h-7 gap-2")}
				>
					<span className="flex h-7 items-center gap-2">
						<StatusDot tone={running ? "blue" : exitFailed ? "red" : "neutral"} size="sm" />
						<span className={cn("min-w-0 flex-1 truncate", !running && "text-muted group-hover/row:text-ink")}>{label}</span>
						<span
							className={cn(
								"ml-auto shrink-0 pl-2 font-sans text-meta tnum group-hover/row:text-ink",
								exitFailed ? "text-red" : "text-muted",
								hasActions && HIDE_ON_ROW_HOVER,
							)}
						>
							{statusLabel}
						</span>
					</span>
					{showWorktree && worktreeLabel && (
						<span className="truncate pb-1 pl-3.5 font-sans text-meta text-muted" data-terminal-worktree="">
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
	};

	const renderProcessRow = (proc: InspectorProcessItem, isFinished = false) => {
		const live = isLiveProcess(proc);
		const tone = processStatusTone(proc.status, proc.exitCode, proc.signal);
		const meta = processRightMeta(proc, now);
		const firstUrl = proc.urls[0];
		const port = processPortOf(firstUrl);
		const pending = processPending[proc.id];
		const pendingAny = Boolean(pending?.stop || pending?.restart || pending?.logs);
		const canOpenProcess = canControlProcesses && connected;
		const restartDisabled = !connected || botControlled || pendingAny;
		const stopDisabled = !connected || botControlled || pendingAny || !live;
		const controlReason = botControlled
			? "Take over the agent to control processes"
			: !connected
				? "Reconnect to control processes"
				: pending
					? "Working…"
					: undefined;
		const rowTip = !canControlProcesses ? undefined : !connected ? "Reconnect to view process logs" : undefined;
		return (
			<li
				key={proc.id}
				data-highlights-process={proc.id}
				data-process-status={proc.status}
				onClick={(event) => {
					if (!canOpenProcess) return;
					if (
						event.target instanceof Element &&
						event.target.closest("[data-highlights-process-port], [data-highlights-restart-process], [data-highlights-stop-process]")
					)
						return;
					openProcessDrilldown(proc);
				}}
				className={cn(
					"group/row relative flex h-7 items-center rounded-sm px-2 text-ui text-ink transition-colors duration-[120ms] hover:bg-hover",
					canControlProcesses && "[@media(hover:none)]:pr-14",
					isFinished && "text-muted",
				)}
			>
				<Pressable
					variant="unstyled"
					type="button"
					onClick={(event) => {
						event.stopPropagation();
						openProcessDrilldown(proc);
					}}
					disabled={!canOpenProcess}
					aria-label={`${proc.name} — ${meta.text}`}
					{...tip(rowTip)}
					className={cn(
						"flex h-7 w-auto min-w-0 shrink grow-0 items-center gap-2 rounded-sm text-left text-ui text-ink disabled:opacity-100",
						ROW_FOCUS_CLS,
					)}
				>
					<StatusDot tone={tone} size="sm" pulse={false} />
					<span className={cn("min-w-0 truncate", isFinished && "text-muted")}>{proc.name}</span>
				</Pressable>
				{port && firstUrl && (
					<Pressable
						variant="unstyled"
						type="button"
						onClick={(event) => {
							event.stopPropagation();
							handleOpenUrl(firstUrl);
						}}
						data-highlights-process-port={port}
						{...tip(localIsCurrentNode && canOpenProcessUrlExternally(firstUrl) ? `Open ${firstUrl}` : `Copy ${firstUrl}`)}
						className={cn(
							"relative ml-1.5 h-6 shrink-0 rounded-xs px-1 font-mono text-meta text-muted hover:text-ink hover:underline",
							ROW_FOCUS_CLS,
						)}
					>
						{port}
					</Pressable>
				)}
				<span
					className={cn(
						"ml-auto shrink-0 pl-2 text-right font-sans text-meta tnum group-hover/row:text-ink",
						meta.tone === "red" ? "text-red" : "text-muted",
						canControlProcesses && HIDE_ON_ROW_HOVER,
					)}
				>
					{meta.text}
				</span>
				{canControlProcesses && (
					<div className={ROW_ACTIONS_CLS}>
						<IconButton
							label={`Restart process ${proc.name}`}
							type="button"
							disabled={restartDisabled}
							aria-busy={pending?.restart || undefined}
							onClick={() => void runProcessAction(proc.id, "restart")}
							data-highlights-restart-process={proc.id}
							{...tip(controlReason ?? "Restart process")}
							size="icon-xs"
						>
							{pending?.restart ? <WorkingRing size={14} /> : <RotateCw {...uiIcon(14)} />}
						</IconButton>
						<IconButton
							label={`Stop process ${proc.name}`}
							type="button"
							disabled={stopDisabled}
							aria-busy={pending?.stop || undefined}
							onClick={() => void runProcessAction(proc.id, "stop")}
							data-highlights-stop-process={proc.id}
							{...tip(controlReason ?? "Stop process")}
							className="hover:bg-red/10 hover:text-red"
							size="icon-xs"
						>
							{pending?.stop ? <WorkingRing size={14} /> : <Square {...uiIcon(14)} className="shrink-0" />}
						</IconButton>
					</div>
				)}
			</li>
		);
	};

	const isDrilledDown = drilldown !== null;
	const inspectorMode = drilldown ? drilldown.kind : "overview";
	const paneAnchor = <span ref={paneAnchorRef} hidden aria-hidden="true" data-inspector-anchor="" />;
	const handleInspectorKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		if (event.key !== "Escape") return;
		if (subagentHover) {
			(event as KeyboardEvent<HTMLElement> & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
			event.stopPropagation();
			hideSubagentHover(0);
			return;
		}
		if (narrow) return;
		event.stopPropagation();
		if (drilldown) popDrilldown();
		else onClose();
	};

	const drilldownContent = drilldown ? (
		drilldown.kind === "room" ? (
			<InspectorRoomDrilldown
				roomName={drilldown.room}
				sheet={narrow}
				onBack={popDrilldown}
				onClose={onClose}
				{...(onSelectChatroom ? { onOpenFullRoom: (room) => onSelectChatroom(room) } : {})}
			/>
		) : drilldown.kind === "memory" ? (
			<InspectorMemoryDrilldown
				memory={memory}
				sheet={narrow}
				{...(drilldown.noteId ? { initialNoteId: drilldown.noteId } : {})}
				{...(drilldown.scopeKey ? { initialScopeKey: drilldown.scopeKey } : {})}
				onBack={popDrilldown}
				onClose={onClose}
				{...(onOpenMemory ? { onOpenFullMemory: onOpenMemory } : {})}
			/>
		) : drilldown.kind === "chatrooms" ? (
			<InspectorChatroomsDrilldown
				chatrooms={chatroomsList}
				loading={inspectorChatrooms.loading}
				sheet={narrow}
				onSelectRoom={(room) => {
					if (api) pushDrilldown({ kind: "room", room });
					else onSelectChatroom?.(room);
				}}
				onBack={popDrilldown}
				onClose={onClose}
				{...(onSelectChatroom ? { onOpenFull: () => onSelectChatroom("") } : {})}
			/>
		) : drilldown.kind === "changes" ? (
			<InspectorChangesDrilldown
				files={filesList}
				diffStat={worktreeDiffStat}
				truncated={changedFilesTruncated}
				sheet={narrow}
				onSelectFile={onSelectChangedFile}
				onOpenCode={onOpenCodeChanges}
				onBack={popDrilldown}
				onClose={onClose}
			/>
		) : drilldown.kind === "process" ? (
			<InspectorProcessDrilldown
				process={processList.find((proc) => proc.id === drilldown.processId) ?? drilldown.initial}
				processId={drilldown.processId}
				sheet={narrow}
				logs={processLogs[drilldown.processId]}
				pending={processPending[drilldown.processId]}
				canControl={canControlProcesses}
				connected={connected}
				botControlled={botControlled}
				onRefresh={() => void runProcessAction(drilldown.processId, "logs")}
				onRestart={() => void runProcessAction(drilldown.processId, "restart")}
				onStop={() => void runProcessAction(drilldown.processId, "stop")}
				onOpenUrl={handleOpenUrl}
				canOpenUrl={(url) => localIsCurrentNode && canOpenProcessUrlExternally(url)}
				onBack={popDrilldown}
				onClose={onClose}
			/>
		) : (
			<div className="flex min-h-0 flex-1 flex-col" data-inspector-other-terminals-view="">
				<DrilldownHeader
					sheet={narrow}
					title="Other worktrees"
					meta={<span className="shrink-0 font-sans text-meta text-muted tnum">{otherWorktreeTerminals.length}</span>}
					onBack={popDrilldown}
					onClose={onClose}
				/>
				<div className="min-h-0 flex-1 overflow-y-auto p-1.5">
					<ul className="m-0 flex list-none flex-col gap-0.5 p-0">{otherWorktreeTerminals.map((item) => renderTerminalRow(item, true))}</ul>
				</div>
			</div>
		)
	) : null;

	const overviewContent = (() => {
		const subagentBlock = hasSubagentItems ? (
			settledOnlySubagents ? (
				<section data-highlights-section="subagents" data-highlights-subagents-collapsed="">
					<Pressable
						variant="row"
						type="button"
						aria-expanded={doneSubagentsExpanded}
						onClick={() => setDoneSubagentsExpanded((cur) => !cur)}
						data-highlights-subagents-summary=""
						data-highlights-subagents-done=""
						className={cn(
							"group/row relative h-7 w-full gap-2 rounded-sm px-2 text-ui text-ink duration-[120ms] select-none hover:bg-hover",
							ROW_FOCUS_CLS,
						)}
					>
						<span className={LEADING_SLOT}>
							<Users {...uiIcon(14)} className="shrink-0" />
						</span>
						<span className="min-w-0 flex-1 truncate">Subagents</span>
						{" "}
						<span className="shrink-0 font-sans text-meta text-muted group-hover/row:text-ink tnum">
							{doneSubagentRows.length} done
						</span>
						<ChevronRight
							{...uiIcon(14)}
							className={cn("shrink-0 text-muted transition-transform duration-[120ms]", doneSubagentsExpanded && "rotate-90")}
						/>
					</Pressable>
					{doneSubagentsExpanded && (
						<div className="mt-0.5 pl-4">
							<ul className="m-0 flex list-none flex-col gap-0.5 p-0">{doneSubagentRows.map(renderSubagentRow)}</ul>
						</div>
					)}
				</section>
			) : (
				<HighlightsSection
					sectionKey="subagents"
					title="Subagents"
					icon={<Users {...uiIcon(14)} className="shrink-0" />}
					count={liveSubagentRows.length}
					open={!collapsedSections.subagents}
					onOpenChange={(o) => setSectionOpen("subagents", o)}
					right={
						doneSubagentRows.length > 0 && !collapsedSections.subagents ? (
							<SettledToggle
								label={`${doneSubagentRows.length} done`}
								expanded={doneSubagentsExpanded}
								onClick={() => setDoneSubagentsExpanded((cur) => !cur)}
								dataAttrName="data-highlights-subagents-done"
								ariaLabel={`${doneSubagentsExpanded ? "Hide" : "Show"} ${doneSubagentRows.length} done subagents`}
							/>
						) : undefined
					}
				>
					<ul className="m-0 flex list-none flex-col gap-0.5 p-0">{visibleSubagentRows.map(renderSubagentRow)}</ul>
					{liveSubagentRows.length > MAX_SUBAGENT_ROWS && (
						<Pressable
							variant="row"
							type="button"
							aria-expanded={subagentsExpanded}
							onClick={() => setSubagentsExpanded((cur) => !cur)}
							data-highlights-subagents-more=""
							className={cn(
								"h-7 w-full gap-2 rounded-sm px-2 text-meta text-muted duration-[120ms] select-none hover:bg-hover hover:text-ink",
								ROW_FOCUS_CLS,
							)}
						>
							<span className="inline-flex size-6 shrink-0 items-center justify-center">
								<ChevronRight
									{...uiIcon(14)}
									className={cn("shrink-0 text-muted transition-transform duration-[120ms]", subagentsExpanded && "rotate-90")}
								/>
							</span>
							<span>{subagentsExpanded ? "Fewer" : `${hiddenLiveSubagentCount} more`}</span>
						</Pressable>
					)}
					{doneSubagentsExpanded && (
						<ul className="m-0 flex list-none flex-col gap-0.5 p-0">{doneSubagentRows.map(renderSubagentRow)}</ul>
					)}
				</HighlightsSection>
			)
		) : null;

		const processBlock =
			visibleProcesses.length > 0 ? (
				<HighlightsSection
					sectionKey="processes"
					title="Processes"
					icon={<Cpu {...uiIcon(14)} className="shrink-0" />}
					count={visibleProcesses.length}
					open={!collapsedSections.processes}
					onOpenChange={(o) => setSectionOpen("processes", o)}
					right={
						finishedProcesses.length > 0 && !collapsedSections.processes ? (
							<SettledToggle
								label={`${finishedProcesses.length} finished`}
								expanded={finishedProcessesOpen}
								onClick={() => setFinishedProcessesOpen((cur) => !cur)}
								dataAttrName="data-highlights-process-finished-toggle"
								ariaLabel={`${finishedProcessesOpen ? "Hide" : "Show"} ${finishedProcesses.length} finished processes`}
							/>
						) : undefined
					}
				>
					<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
						{visibleProcesses.map((proc) => renderProcessRow(proc))}
						{finishedProcessesOpen && finishedProcesses.map((proc) => renderProcessRow(proc, true))}
					</ul>
				</HighlightsSection>
			) : null;

		const terminalsBlock =
			terminalsList.length > 0 ? (
				<HighlightsSection
					sectionKey="terminals"
					title="Terminals"
					icon={<Terminal {...uiIcon(14)} className="shrink-0" />}
					count={currentWorktreeTerminals.length}
					open={!collapsedSections.terminals}
					onOpenChange={(o) => setSectionOpen("terminals", o)}
					right={
						onNewTerminal ? (
							<IconButton
								label="New terminal"
								type="button"
								disabled={!connected}
								onClick={onNewTerminal}
								data-highlights-new-terminal=""
								{...tip("New terminal in current worktree")}
								size="icon-xs"
								className="mr-0"
							>
								<Plus {...uiIcon(14)} />
							</IconButton>
						) : undefined
					}
				>
					{currentWorktreeTerminals.length > 0 && (
						<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
							{currentWorktreeTerminals.map((item) => renderTerminalRow(item))}
						</ul>
					)}
					{otherWorktreeTerminals.length > 0 && (
						<Pressable
							variant="row"
							type="button"
							onClick={() => {
								hideSubagentHover(0);
								pushDrilldown({ kind: "other-terminals" });
							}}
							data-highlights-other-worktrees=""
							className={cn(
								"h-7 w-full gap-2 rounded-sm px-2 text-meta text-muted duration-[120ms] select-none hover:bg-hover hover:text-ink",
								ROW_FOCUS_CLS,
							)}
						>
							<span className="min-w-0 flex-1 truncate">{otherWorktreeTerminals.length} in other worktrees</span>
							<ChevronRight {...uiIcon(14)} className="shrink-0 text-muted" />
						</Pressable>
					)}
				</HighlightsSection>
			) : null;

		const summaryRows: ReactNode[] = [];
		if (boardCards.length > 0) {
			summaryRows.push(
				<SummaryRow
					key="board"
					summary="board"
					icon={<Layers {...uiIcon(14)} className="shrink-0" />}
					label="Board"
					count={`${boardDone}/${boardCards.length}`}
					onClick={() => onOpenBoard?.()}
					tipText="Open Board"
				/>,
			);
		}
		if (filesList.length > 0) {
			summaryRows.push(
				<SummaryRow
					key="changes"
					summary="changes"
					icon={<GitCompareArrows {...uiIcon(14)} className="shrink-0" />}
					label="Changes"
					count={`${filesList.length}${changedFilesTruncated ? "+" : ""}`}
					extra={
						!changedFilesTruncated &&
						typeof worktreeDiffStat?.added === "number" &&
						typeof worktreeDiffStat?.removed === "number" ? (
							<DiffStatBadges insertions={worktreeDiffStat.added} deletions={worktreeDiffStat.removed} />
						) : undefined
					}
					onClick={() => {
						hideSubagentHover(0);
						pushDrilldown({ kind: "changes" });
					}}
					tipText="Open Changes"
				/>,
			);
		}
		if (chatroomsList.length > 0) {
			summaryRows.push(
				<SummaryRow
					key="chatrooms"
					summary="chatrooms"
					icon={<Hash {...uiIcon(14)} className="shrink-0" />}
					label="Chatrooms"
					count={chatroomsList.length}
					extra={
						totalChatroomUnread > 0 ? (
							<span data-chatrooms-header-unread={totalChatroomUnread} className="shrink-0 font-sans text-meta font-medium text-blue tnum">
								{totalChatroomUnread} new
							</span>
						) : undefined
					}
					onClick={() => {
						hideSubagentHover(0);
						pushDrilldown({ kind: "chatrooms" });
					}}
					tipText="Open Chatrooms"
				/>,
			);
		}
		if (memorySessionCount > 0) {
			summaryRows.push(
				<SummaryRow
					key="memory"
					summary="memory"
					icon={<Brain {...uiIcon(14)} className="shrink-0" />}
					label="Memory"
					count={memorySessionCount}
					onClick={() => {
						hideSubagentHover(0);
						pushDrilldown({ kind: "memory" });
					}}
					tipText="Open Memory"
				/>,
			);
		}
		if (terminalsList.length === 0) {
			summaryRows.push(
				<Pressable
					key="terminal-add"
					variant="row"
					type="button"
					onClick={onNewTerminal}
					disabled={!canNewTerminal}
					data-highlights-new-terminal=""
					data-highlights-terminal-add=""
					{...tip(canNewTerminal ? "New terminal in current worktree" : !connected ? "Reconnect to open a terminal" : "Terminals are unavailable")}
					className={cn(
						"group/row relative h-7 w-full gap-2 rounded-sm px-2 text-ui text-muted duration-[120ms] select-none hover:bg-hover hover:text-ink",
						ROW_FOCUS_CLS,
					)}
				>
					<span className={LEADING_SLOT}>
						<Plus {...uiIcon(14)} className="shrink-0" />
					</span>
					<span className="min-w-0 flex-1 truncate">Terminal</span>
				</Pressable>,
			);
		}
		const summaryBlock =
			summaryRows.length > 0 ? <div className="flex flex-col gap-0.5">{summaryRows}</div> : null;

		const blocks: ReactNode[] = [];
		if (subagentBlock) {
			blocks.push(
				<div key="subagents" data-highlights-block="subagents">
					{subagentBlock}
				</div>,
			);
		}
		if (processBlock) {
			blocks.push(
				<div key="processes" data-highlights-block="processes">
					{processBlock}
				</div>,
			);
		}
		if (terminalsBlock) {
			blocks.push(
				<div key="terminals" data-highlights-block="terminals">
					{terminalsBlock}
				</div>,
			);
		}
		if (summaryBlock) {
			blocks.push(
				<div key="summary" data-highlights-block="summary">
					{summaryBlock}
				</div>,
			);
		}
		return (
			<div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-1.5">
				{blocks.flatMap((block, index) =>
					index === 0 ? [block] : [<HairlineDivider key={`divider-${index}`} />, block],
				)}
			</div>
		);
	})();

	const inspectorContent = (
		<>
			{drilldown ? (
				drilldownContent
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
					{overviewContent}
				</>
			)}
			{subagentHover && hoveredRow && virtualHoverAnchor && (
				<PreviewCard open onOpenChange={() => {}}>
					<PreviewCardContent
						anchor={virtualHoverAnchor}
						side="left"
						align="start"
						sideOffset={8}
						collisionPadding={8}
						collisionAvoidance={{ side: "none", align: "shift", fallbackAxisSide: "none" }}
						passive
						className="flex w-[308px] max-w-[calc(100vw-24px)] flex-col gap-2 p-3"
						data-agent-hover-card={subagentHover.key}
						data-inspector-subagent-hover-card={subagentHover.key}
						{...({ "data-instant": subagentHover.instant ? "" : undefined } as Record<string, string | undefined>)}
					>
						<AgentHoverCardBody
							key={subagentHover.key}
							agent={syntheticSubagent(hoveredRow, now).agent}
							placement={syntheticSubagent(hoveredRow, now).placement}
							nodeId={nodeId ?? ""}
							nodeName={nodeName ?? nodeId ?? ""}
							host={nodeName ?? nodeId ?? ""}
							branch={hoveredRow.worktree?.branch}
							now={now}
							stateOverride={{
								label: syntheticSubagent(hoveredRow, now).stateLabel,
								tone: syntheticSubagent(hoveredRow, now).stateTone,
							}}
							facePackOverride="model"
						/>
					</PreviewCardContent>
				</PreviewCard>
			)}
		</>
	);

	if (!open) return null;

	if (narrow) {
		return (
			<>
				{paneAnchor}
				<Sheet
					open
					onOpenChange={(next) => {
						if (next) return;
						if (drilldown) popDrilldown();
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
						onPointerDown={() => hideSubagentHover(0)}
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
				onPointerDown={() => hideSubagentHover(0)}
				className={cn(
					"surface-popover pointer-events-auto absolute top-6 right-6 z-20 flex max-h-[calc(100%-48px)] flex-col overflow-hidden text-ui text-ink outline-none select-none transition-[width] duration-[180ms] motion-reduce:transition-none",
					isDrilledDown ? "w-[min(360px,calc(100%-48px))]" : "w-[288px]",
					className,
				)}
			>
				{inspectorContent}
			</aside>
		</>
	);
}
