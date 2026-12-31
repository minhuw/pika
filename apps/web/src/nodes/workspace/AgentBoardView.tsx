/**
 * Per-Agent Kanban (`AgentBoardView`) rendered in the main canvas when the composer `Board done/total`
 * chip is opened. Read-only in v1: the Agent stays the single writer of its session board, while the
 * owner can inspect cards, jump to linked workers, clear settled cards, and see the session Goal banner.
 */
import { ArrowLeft, ChevronRight, Target } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import {
	Badge,
	Button,
	cn,
	EmptyState,
	IconButton,
	PaneHeader,
	Pressable,
	StatusDot,
	StatusLabel,
	type StatusTone,
} from "../../components/ui";
import { useMediaQuery } from "../../lib/hooks";
import { asRecord } from "../../session/timeline";
import { type AgentThreadState, agentLabel } from "../client";
import { isBotControlledAgent } from "./cloudCollaboration";
import { type AgentAttachEntry, type AgentInfo, type OrchestrationWorker, sanitize as cleanText } from "../contract";
import {
	isSteerableWorker,
	isWorkerActiveStatus,
	type OrchestrationSelection,
	parseOrchestrationView,
	type UnifiedSwarmCard,
	type UnifiedWorkerNode,
} from "./orchestration";
import type { WorkspaceSwarmCardStatus } from "./swarm-board";

const NARROW_BOARD_QUERY = "(max-width: 639px)";
const NARROW_BOARD_PANE_PX = 720;
const GOAL_ENTRY_TYPE = "goal-state";

export type AgentGoalStateName = "active" | "paused" | "blocked" | "waiting" | "budget" | "completed" | "stopped";

const GOAL_STATES: ReadonlySet<string> = new Set<AgentGoalStateName>([
	"active",
	"paused",
	"blocked",
	"waiting",
	"budget",
	"completed",
	"stopped",
]);

const GOAL_TONES: Readonly<Record<AgentGoalStateName, StatusTone>> = {
	active: "blue",
	waiting: "blue",
	paused: "yellow",
	blocked: "yellow",
	budget: "yellow",
	completed: "green",
	stopped: "neutral",
};

export interface AgentGoalState {
	objective: string;
	state: AgentGoalStateName;
	budget: number | null;
	usage: number;
	reason: string;
}

/** Reads the latest persisted `customType: "goal-state"` snapshot from session entries. */
export function latestGoalStateFromEntries(entries: readonly AgentAttachEntry[] | undefined): AgentGoalState | undefined {
	if (!entries?.length) return undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = asRecord(entries[i]);
		if (entry?.type !== "custom" || entry.customType !== GOAL_ENTRY_TYPE) continue;
		const data = asRecord(entry.data);
		if (!data || data.version !== 1) return undefined;
		const objective = typeof data.objective === "string" ? cleanText(data.objective).trim() : "";
		const state = typeof data.state === "string" && GOAL_STATES.has(data.state) ? (data.state as AgentGoalStateName) : undefined;
		const budget =
			data.budget === null
				? null
				: typeof data.budget === "number" && Number.isSafeInteger(data.budget) && data.budget > 0
					? data.budget
					: undefined;
		const usage = typeof data.usage === "number" && Number.isSafeInteger(data.usage) && data.usage >= 0 ? data.usage : undefined;
		const reason = typeof data.reason === "string" ? cleanText(data.reason).trim() : "";
		if (!objective || !state || budget === undefined || usage === undefined) return undefined;
		return { objective, state, budget, usage, reason };
	}
	return undefined;
}

const COLUMNS: readonly { key: string; title: string; statuses: readonly WorkspaceSwarmCardStatus[] }[] = [
	{ key: "todo", title: "To do", statuses: ["todo"] },
	{ key: "doing", title: "Doing", statuses: ["doing"] },
	{ key: "blocked", title: "Blocked", statuses: ["blocked"] },
	{ key: "done", title: "Done", statuses: ["done", "failed", "dropped"] },
];

function workerStatusTone(status: string): StatusTone {
	const lower = status.trim().toLowerCase();
	if (lower === "failed" || lower === "error") return "red";
	if (lower === "done" || lower === "completed" || lower === "ok") return "green";
	if (lower === "blocked" || lower === "waiting" || lower === "conflict") return "yellow";
	if (lower === "running" || lower === "doing" || lower === "active" || lower === "queued" || lower === "working") return "blue";
	return "neutral";
}

function workerNode(worker: OrchestrationWorker): UnifiedWorkerNode {
	return {
		...worker,
		depth: 0,
		label: worker.description ?? worker.role ?? worker.id,
		active: isWorkerActiveStatus(worker.status),
		steerable: isSteerableWorker(worker),
	};
}

function GoalBanner({ goal }: { goal: AgentGoalState }) {
	const tone = GOAL_TONES[goal.state];
	return (
		<section data-agent-goal="" data-goal-state={goal.state} aria-label="Goal" className="mb-4 rounded-sm bg-soft px-4 py-3">
			<div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
				<span className="inline-flex items-center gap-1.5 text-meta font-medium text-muted">
					<Target {...uiIcon(14)} className="shrink-0 opacity-80" />
					<span>Goal</span>
				</span>
				<StatusLabel tone={tone} pulse={goal.state === "active"} data-goal-state-label={goal.state}>
					{goal.state}
				</StatusLabel>
				<span className="ml-auto shrink-0 text-meta text-subtle tabular-nums" data-goal-usage={goal.usage}>
					{goal.budget !== null ? `${goal.usage} / ${goal.budget} tokens` : `${goal.usage} tokens`}
				</span>
			</div>
			<p className="mt-1.5 text-ui font-medium break-words text-ink" data-goal-objective="">
				{goal.objective}
			</p>
			{goal.reason && (
				<p className="mt-0.5 text-meta break-words text-muted" data-goal-reason="">
					{goal.reason}
				</p>
			)}
		</section>
	);
}

function BoardCard({
	card,
	onSelectDescendant,
}: {
	card: UnifiedSwarmCard;
	onSelectDescendant: (selection: OrchestrationSelection) => void;
}) {
	const worker = card.worker;
	const workerId = worker?.id ?? card.workerId ?? card.agent;
	const workerLabel = worker?.description ?? worker?.role ?? card.agent ?? workerId;
	const openWorker = () => {
		if (worker) onSelectDescendant({ kind: "worker", worker: workerNode(worker) });
		else onSelectDescendant({ kind: "swarm_card", card });
	};
	return (
		<li data-board-card={card.id} data-board-status={card.status} className="rounded-sm bg-raised px-2.5 py-2">
			<div className="flex items-start gap-1.5">
				<p className="min-w-0 flex-1 text-ui font-medium break-words text-ink" data-board-card-title="">
					{card.title}
				</p>
				{card.status === "failed" && (
					<Badge variant="red" className="shrink-0">
						Failed
					</Badge>
				)}
				{card.status === "dropped" && <Badge className="shrink-0">Dropped</Badge>}
			</div>
			{card.note && (
				<p className={cn("mt-1 text-meta break-words", card.status === "blocked" ? "text-yellow" : "text-muted")} data-board-card-note="">
					{card.note}
				</p>
			)}
			<div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5 text-meta text-subtle">
				<span className="shrink-0 font-mono text-meta text-subtle" data-board-card-id="">
					{card.id}
				</span>
				{workerId && (
					<Pressable
						type="button"
						variant="chip"
						onClick={(event) => {
							event.stopPropagation();
							openWorker();
						}}
						data-board-worker-chip={workerId}
						aria-label={`Open worker ${workerLabel}`}
						className="min-w-0 max-w-full gap-1 rounded-xs bg-soft px-1.5 py-0.5 text-meta font-medium text-muted hover:bg-soft-hover hover:text-ink"
					>
						<StatusDot tone={worker ? workerStatusTone(worker.status) : "neutral"} size="sm" />
						<span className="min-w-0 truncate">{workerLabel}</span>
					</Pressable>
				)}
			</div>
		</li>
	);
}

export interface AgentBoardViewProps {
	agent: AgentInfo;
	thread?: AgentThreadState;
	home: string;
	swarmActive?: boolean;
	connected?: boolean;
	onBack: () => void;
	onClearSettled: () => void;
	onSelectDescendant: (selection: OrchestrationSelection) => void;
	className?: string;
}

export function AgentBoardView({
	agent,
	thread,
	home,
	swarmActive = false,
	connected = true,
	onBack,
	onClearSettled,
	onSelectDescendant,
	className,
}: AgentBoardViewProps) {
	const rootRef = useRef<HTMLDivElement>(null);
	const narrowViewport = useMediaQuery(NARROW_BOARD_QUERY);
	useLayoutEffect(() => {
		rootRef.current?.focus({ preventScroll: true });
	}, []);
	const [paneWidth, setPaneWidth] = useState(() => (typeof window === "undefined" ? 1024 : window.innerWidth));
	useLayoutEffect(() => {
		const el = rootRef.current;
		if (!el) return;
		const measure = (width: number) => {
			if (width > 0) setPaneWidth(width);
		};
		measure(el.getBoundingClientRect().width);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0];
			measure(entry && entry.contentRect.width > 0 ? entry.contentRect.width : el.getBoundingClientRect().width);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const view = useMemo(
		() => parseOrchestrationView(thread?.orchestrationState, { swarmActive }),
		[thread?.orchestrationState, swarmActive],
	);
	const goal = useMemo(() => latestGoalStateFromEntries(thread?.entries), [thread?.entries]);
	const agentTitle = agentLabel(agent, home);
	const narrow = narrowViewport || paneWidth < NARROW_BOARD_PANE_PX;
	const botControlled = isBotControlledAgent(agent);
	const clearDisabled = !connected || botControlled;

	return (
		<div
			ref={rootRef}
			tabIndex={-1}
			role="region"
			aria-label={`Board for ${agentTitle}`}
			data-agent-board=""
			data-board-layout={narrow ? "list" : "columns"}
			className={cn("flex min-h-0 min-w-0 flex-1 flex-col bg-page text-ink outline-none", className)}
		>
			<PaneHeader
				data-agent-board-header=""
				leading={
					<IconButton label={`Back to ${agentTitle}`} onClick={onBack} data-board-back="" className="shrink-0">
						<ArrowLeft {...uiIcon(14)} />
					</IconButton>
				}
				actions={
					view.summary.settledCards > 0 ? (
						<Button
							type="button"
							variant="secondary"
							size="sm"
							disabled={clearDisabled}
							title={
								clearDisabled
									? botControlled
										? "Take over the agent to clear settled cards"
										: "Reconnect to clear settled cards"
									: undefined
							}
							onClick={() => {
								if (!clearDisabled) onClearSettled();
							}}
							data-board-clear=""
						>
							Clear done
						</Button>
					) : undefined
				}
			>
				<nav aria-label="Breadcrumb" data-board-breadcrumb="" className="flex min-w-0 items-center gap-1 text-ui">
					<Pressable
						type="button"
						variant="unstyled"
						onClick={onBack}
						data-board-breadcrumb-agent=""
						className="min-w-0 truncate rounded-xs px-1 py-0.5 font-medium text-muted hover:bg-hover hover:text-ink"
					>
						{agentTitle}
					</Pressable>
					<ChevronRight {...uiIcon(14)} className="shrink-0 text-subtle" />
					<span className="shrink-0 font-semibold text-ink" data-board-breadcrumb-current="">
						Board
					</span>
				</nav>
			</PaneHeader>

			<div className="min-h-0 flex-1 overflow-y-auto scroll-stable px-5 py-4" data-agent-board-body="">
				{goal && <GoalBanner goal={goal} />}
				{view.cards.length === 0 ? (
					<EmptyState title="No cards on this board yet">Cards the agent creates appear here.</EmptyState>
				) : (
					<div data-board-columns="" className={narrow ? "flex flex-col gap-4" : "grid grid-cols-4 items-start gap-3"}>
						{COLUMNS.map((column) => {
							const cards = view.cards.filter((card) => column.statuses.includes(card.status));
							return (
								<section
									key={column.key}
									data-board-column={column.key}
									aria-label={column.title}
									className="min-w-0 rounded-sm bg-soft p-2.5"
								>
									<div className="mb-2 flex items-baseline justify-between px-1 text-meta font-medium text-subtle">
										<span>{column.title}</span>
										<span className="tabular-nums">{cards.length}</span>
									</div>
									{cards.length > 0 ? (
										<ul className="space-y-1.5">
											{cards.map((card) => (
												<BoardCard key={card.id} card={card} onSelectDescendant={onSelectDescendant} />
											))}
										</ul>
									) : (
										<p className="px-1 py-2 text-meta text-subtle">None</p>
									)}
								</section>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}
