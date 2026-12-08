import { AlertTriangle, GitBranch, Lock, Send, Square, Wrench, X } from "lucide-react";
import { type FormEvent, useContext, useEffect, useState } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { BUTTON, cx } from "../../components/ui";
import { ApiContext } from "../../lib/api";
import type { Turn } from "../../lib/types";
import { tip } from "../chrome/Tooltips";
import type {
	AgentOrchestrationCommand,
	AgentStopTaskResult,
	OrchestrationWorker,
	OrchestrationWorkerWorktree,
	OrchestrationWorktreeStatus,
	StopTaskTarget,
} from "../contract";
import { type AgentMutationMeta, stopTaskTargetKey } from "../optimistic-ledger";
import {
	isSteerableWorker,
	isWorkerActiveStatus,
	type OrchestrationSelection,
	worktreeBadgeLabel,
} from "./orchestration";
import { WorkingRing } from "./status";
import { errorMessage } from "./threadCanvasHooks";

export interface OrchestrationInspectorProps {
	selection: OrchestrationSelection;
	connected: boolean;
	onClose: () => void;
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onSteerWorker?: (workerId: string, message: string) => Promise<void>;
	onOrchestrationCommand?: (command: AgentOrchestrationCommand) => Promise<void>;
	mutationMeta?: AgentMutationMeta;
}

const RED_STATUSES = new Set(["failed", "error"]);
const GREEN_STATUSES = new Set(["done", "completed", "ok", "passed", "merged"]);
const YELLOW_STATUSES = new Set(["waiting", "waiting_input", "waiting_approval", "blocked", "conflict"]);
const BLUE_STATUSES = new Set(["running", "working", "active", "doing", "launching", "deliberating", "queued"]);

function statusDotClass(status: string): string {
	const l = status.toLowerCase();
	if (RED_STATUSES.has(l)) return "bg-red-glyph";
	if (GREEN_STATUSES.has(l)) return "bg-green-glyph";
	if (YELLOW_STATUSES.has(l)) return "bg-yellow-glyph";
	if (BLUE_STATUSES.has(l)) return "bg-blue-glyph";
	return "bg-subtle";
}

function worktreeStatusPillClass(status: OrchestrationWorktreeStatus): string {
	switch (status) {
		case "conflict":
			return "bg-yellow-soft text-yellow";
		case "merged":
			return "bg-green-soft text-green";
		case "active":
			return "bg-blue-soft text-blue";
		case "kept":
			return "bg-[var(--ws-hover,var(--color-hover))] text-muted";
		case "cleaned":
			return "bg-[var(--ws-subtle,var(--color-soft))] text-subtle";
	}
}

const metaRows = (pairs: readonly [string, string | undefined][]) =>
	pairs.filter((p): p is [string, string] => Boolean(p[1])).map(([label, value]) => ({ label, value }));

function selectionKey(selection: OrchestrationSelection): string {
	switch (selection.kind) {
		case "swarm_card":
			return `swarm_card:${selection.card.id}`;
		case "worker":
			return `worker:${selection.worker.id}`;
		case "subagent":
			return `subagent:${selection.node.subagentId}`;
		case "herder_run":
			return `herder_run:${selection.run.runId}`;
		case "herder_step":
			return `herder_step:${selection.run.runId}:${selection.step.stepId}`;
		case "council":
			return `council:${selection.council.councilId}`;
		case "council_advisor":
			return `council_advisor:${selection.council.councilId}:${selection.advisor.advisorId}`;
	}
}

function legacyKindAttr(selection: OrchestrationSelection): string {
	if (selection.kind === "worker" && selection.worker.legacySubagent) return "subagent";
	return selection.kind;
}

interface SelectionViewModel {
	badge: string;
	rolePill?: string;
	modelPill?: string;
	title: string;
	status: string;
	sessionId?: string;
	summary?: string;
	errorText?: string;
	cardNote?: string;
	linkedWorker?: OrchestrationWorker;
	worktree?: OrchestrationWorkerWorktree;
	worktreeBranchOnly?: string;
	meta: Array<{ label: string; value: string }>;
	steerableWorkerId?: string;
}

function selectionDetails(selection: OrchestrationSelection): SelectionViewModel {
	switch (selection.kind) {
		case "swarm_card": {
			const { card } = selection;
			const worker = selection.worker ?? card.worker;
			const steerableWorkerId = worker && isSteerableWorker(worker) ? worker.id : undefined;
			return {
				badge: "Swarm Card",
				...(worker?.role ? { rolePill: worker.role } : card.agent ? { rolePill: `@${card.agent}` } : {}),
				...(worker?.model ? { modelPill: worker.model } : {}),
				title: card.title,
				status: card.status,
				...(worker?.sessionId ? { sessionId: worker.sessionId } : {}),
				...(worker?.output ? { summary: worker.output } : {}),
				...(worker?.error ? { errorText: worker.error } : {}),
				...(card.note ? { cardNote: card.note } : {}),
				...(worker ? { linkedWorker: worker } : {}),
				...(worker?.worktree ? { worktree: worker.worktree } : {}),
				...(steerableWorkerId ? { steerableWorkerId } : {}),
				meta: metaRows([
					["Card", card.id],
					["Assignee", card.agent ? `@${card.agent}` : undefined],
					["Worker", worker?.id ?? card.workerId],
					["Active tool", worker?.activeTool],
					["Session", worker?.sessionId],
				]),
			};
		}
		case "worker": {
			const { worker } = selection;
			const badge = worker.legacySubagent
				? "Subagent"
				: worker.kind === "swarm"
					? "Swarm Worker"
					: worker.kind === "herder"
						? "Herder Worker"
						: worker.kind === "council"
							? "Council Worker"
							: "Worker";
			return {
				badge,
				...(worker.role ? { rolePill: worker.role } : {}),
				...(worker.model ? { modelPill: worker.model } : {}),
				title: worker.label,
				status: worker.status,
				...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
				...(worker.output || worker.description ? { summary: worker.output ?? worker.description } : {}),
				...(worker.error ? { errorText: worker.error } : {}),
				...(worker.worktree ? { worktree: worker.worktree } : {}),
				...(worker.steerable ? { steerableWorkerId: worker.id } : {}),
				meta: metaRows([
					["Worker", worker.id],
					["Role", worker.role],
					["Depth", worker.depth > 0 ? String(worker.depth + 1) : undefined],
					["Active tool", worker.activeTool],
					["Session", worker.sessionId],
				]),
			};
		}
		case "subagent": {
			const { node } = selection;
			return {
				badge: "Subagent",
				...(node.agentType ? { rolePill: node.agentType } : {}),
				...(node.model ? { modelPill: node.model } : {}),
				title: node.label,
				status: node.status,
				...(node.sessionId ? { sessionId: node.sessionId } : {}),
				...(node.output || node.description ? { summary: node.output ?? node.description } : {}),
				meta: metaRows([
					["Type", node.agentType],
					["Depth", node.depth > 0 ? String(node.depth + 1) : undefined],
					["Active tool", node.activeTool],
					["Session", node.sessionId],
				]),
			};
		}
		case "herder_run": {
			const { run } = selection;
			return {
				badge: "Herder Run",
				title: run.title,
				status: run.status,
				...(run.planSummary || run.goal ? { summary: run.planSummary ?? run.goal } : {}),
				meta: metaRows([
					["Run", run.runId],
					["Progress", run.completedSteps !== undefined && run.totalSteps !== undefined ? `${run.completedSteps}/${run.totalSteps} steps` : undefined],
				]),
			};
		}
		case "herder_step": {
			const { run, step } = selection;
			const worker = selection.worker ?? step.worker;
			return {
				badge: "Herder Step",
				...(step.role ? { rolePill: step.role } : {}),
				...(worker?.model ? { modelPill: worker.model } : {}),
				title: step.label,
				status: step.status,
				...(step.sessionId ?? worker?.sessionId ? { sessionId: step.sessionId ?? worker?.sessionId } : {}),
				...(step.summary ?? worker?.output ? { summary: step.summary ?? worker?.output } : {}),
				...(worker?.error ? { errorText: worker.error } : {}),
				...(worker?.worktree ? { worktree: worker.worktree } : step.worktreeBranch ? { worktreeBranchOnly: step.worktreeBranch } : {}),
				meta: metaRows([
					["Run", run.title],
					["Step", step.stepId],
					["Role", step.role],
					["Attempt", step.attempt !== undefined ? String(step.attempt) : undefined],
					["Worker", step.workerId ?? worker?.id],
					["Active tool", worker?.activeTool],
					["Session", step.sessionId ?? worker?.sessionId],
				]),
			};
		}
		case "council": {
			const { council } = selection;
			return {
				badge: "Council",
				title: council.title,
				status: council.status,
				meta: metaRows([
					["Council", council.councilId],
					["Advisors", String(council.advisors.length)],
					["Phase", council.phase],
				]),
			};
		}
		case "council_advisor": {
			const { council, advisor } = selection;
			const worker = selection.worker ?? advisor.worker;
			return {
				badge: "Council Advisor",
				...(advisor.role ? { rolePill: advisor.role } : {}),
				...(advisor.model ?? worker?.model ? { modelPill: advisor.model ?? worker?.model } : {}),
				title: advisor.label,
				status: advisor.status,
				...(advisor.sessionId ?? worker?.sessionId ? { sessionId: advisor.sessionId ?? worker?.sessionId } : {}),
				...(advisor.summary ?? worker?.output ? { summary: advisor.summary ?? worker?.output } : {}),
				...(worker?.error ? { errorText: worker.error } : {}),
				meta: metaRows([
					["Council", council.title],
					["Role", advisor.role],
					["Worker", advisor.workerId ?? worker?.id],
					["Session", advisor.sessionId ?? worker?.sessionId],
				]),
			};
		}
	}
}

interface StopButtonSpec {
	target: StopTaskTarget;
	fallbackCommand: AgentOrchestrationCommand;
	targetId: string;
	variant: "danger" | "secondary";
	busyLabel: string;
	idleLabel: string;
}

interface StopBarConfig {
	barKind: "worker" | "subagent" | "herder" | "council";
	note: string;
	noteAttr?: string;
	buttons: StopButtonSpec[];
}

function getStopBarConfig(selection: OrchestrationSelection): StopBarConfig | null {
	if (selection.kind === "swarm_card") {
		const worker = selection.worker ?? selection.card.worker;
		if (worker && isWorkerActiveStatus(worker.status)) {
			return {
				barKind: "worker",
				note: "Stops the linked worker and any nested child workers.",
				noteAttr: "data-subtree-cancel-label",
				buttons: [
					{
						target: { kind: "worker", workerId: worker.id },
						fallbackCommand: { type: "orchestration", action: "worker_stop", workerId: worker.id },
						targetId: worker.id,
						variant: "danger",
						busyLabel: "Stopping…",
						idleLabel: "Stop Worker",
					},
				],
			};
		}
		return null;
	}
	if (selection.kind === "worker" && selection.worker.active) {
		if (selection.worker.legacySubagent) {
			return {
				barKind: "subagent",
				note: "Stops this subagent and all nested child subagents.",
				noteAttr: "data-subtree-cancel-label",
				buttons: [
					{
						target: { kind: "subagent", subagentId: selection.worker.id },
						fallbackCommand: { type: "orchestration", action: "worker_stop", workerId: selection.worker.id },
						targetId: selection.worker.id,
						variant: "danger",
						busyLabel: "Stopping…",
						idleLabel: "Stop Subagent",
					},
				],
			};
		}
		return {
			barKind: "worker",
			note: "Stops this worker and all nested child workers.",
			noteAttr: "data-subtree-cancel-label",
			buttons: [
				{
					target: { kind: "worker", workerId: selection.worker.id },
					fallbackCommand: { type: "orchestration", action: "worker_stop", workerId: selection.worker.id },
					targetId: selection.worker.id,
					variant: "danger",
					busyLabel: "Stopping…",
					idleLabel: "Stop Worker",
				},
			],
		};
	}
	if (selection.kind === "subagent" && selection.node.running) {
		return {
			barKind: "subagent",
			note: "Stops this subagent and all nested child subagents.",
			noteAttr: "data-subtree-cancel-label",
			buttons: [
				{
					target: { kind: "subagent", subagentId: selection.node.subagentId },
					fallbackCommand: { type: "orchestration", action: "worker_stop", workerId: selection.node.subagentId },
					targetId: selection.node.subagentId,
					variant: "danger",
					busyLabel: "Stopping…",
					idleLabel: "Stop Subagent",
				},
			],
		};
	}
	if (selection.kind === "herder_run" && selection.run.running) {
		return {
			barKind: "herder",
			note: "Cancels the Herder run at the orchestration level.",
			buttons: [
				...(selection.run.launchActive
					? [
							{
								target: { kind: "herder_launch" as const, runId: selection.run.runId },
								fallbackCommand: { type: "orchestration" as const, action: "herder_stop" as const, runId: selection.run.runId, scope: "launch" as const },
								targetId: selection.run.runId,
								variant: "secondary" as const,
								busyLabel: "Stopping…",
								idleLabel: "Stop Launch",
							},
						]
					: []),
				{
					target: { kind: "herder_run", runId: selection.run.runId },
					fallbackCommand: { type: "orchestration", action: "herder_stop", runId: selection.run.runId, scope: "run" },
					targetId: selection.run.runId,
					variant: "danger",
					busyLabel: "Aborting…",
					idleLabel: "Abort Run",
				},
			],
		};
	}
	if (selection.kind === "council" && selection.council.running) {
		return {
			barKind: "council",
			note: "Stops the active council deliberation and all participating advisors.",
			buttons: [
				{
					target: { kind: "council", councilId: selection.council.councilId },
					fallbackCommand: { type: "orchestration", action: "council_stop", councilId: selection.council.councilId },
					targetId: selection.council.councilId,
					variant: "danger",
					busyLabel: "Stopping…",
					idleLabel: "Stop Council",
				},
			],
		};
	}
	return null;
}

const READONLY_NOTES: Partial<Record<OrchestrationSelection["kind"], { attr: string; text: string }>> = {
	herder_step: {
		attr: "data-herder-step-readonly-note",
		text: "Individual Herder steps are read-only and cannot be stopped separately. Stop or abort from the parent Herder run.",
	},
	council_advisor: {
		attr: "data-council-advisor-readonly-note",
		text: "Individual council advisors are read-only. Stop the deliberation from the Council header.",
	},
};

function MemberListSection({
	ariaLabel,
	heading,
	items,
}: {
	ariaLabel: string;
	heading: string;
	items: readonly { id: string; label: string; status: string; branch?: string }[];
}) {
	if (items.length === 0) return null;
	return (
		<section className="space-y-1.5" aria-label={ariaLabel}>
			<h3 className="font-sans text-[12px] font-medium text-subtle">{heading}</h3>
			<ul className="space-y-1">
				{items.map((item) => (
					<li
						key={item.id}
						className="flex items-center justify-between gap-2 rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-2.5 py-1.5 text-[12px]"
					>
						<span className="inline-flex min-w-0 items-center gap-1.5">
							<span className={cx("size-[5px] shrink-0 rounded-full", statusDotClass(item.status))} aria-hidden="true" />
							<span className="truncate text-ink">{item.label}</span>
							{item.branch && (
								<span className="hidden shrink-0 rounded-[4px] bg-[var(--ws-hover,var(--color-hover))] px-1 py-px font-mono text-[11px] text-subtle sm:inline">
									{item.branch}
								</span>
							)}
						</span>
						<span className="shrink-0 font-sans text-[11px] text-subtle">{item.status}</span>
					</li>
				))}
			</ul>
		</section>
	);
}

function WorktreePanel({ worktree, branchOnly }: { worktree?: OrchestrationWorkerWorktree; branchOnly?: string }) {
	if (!worktree && !branchOnly) return null;
	const conflicts = worktree?.conflictFiles ?? [];
	const isConflict = worktree?.status === "conflict" || conflicts.length > 0;

	return (
		<section
			aria-label="Worktree"
			data-orchestration-worktree=""
			data-orchestration-worktree-status={worktree?.status ?? "active"}
			className={cx(
				"space-y-2 rounded-[6px] px-3 py-2.5",
				isConflict ? "bg-yellow-soft/45" : "bg-[var(--ws-subtle,var(--color-soft))]",
			)}
		>
			<div className="flex items-center justify-between gap-2">
				<span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[12px] font-medium text-ink">
					<GitBranch size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0 text-muted" />
					<span className="truncate" {...tip(worktree?.branch ?? branchOnly)}>
						{worktree?.branch ?? branchOnly}
					</span>
				</span>
				{worktree && (
					<span
						data-worktree-status-pill={worktree.status}
						className={cx("shrink-0 rounded-[4px] px-1.5 py-0.5 font-sans text-[11px] font-medium", worktreeStatusPillClass(worktree.status))}
					>
						{worktreeBadgeLabel(worktree.status)}
					</span>
				)}
			</div>

			{worktree?.path && (
				<p className="truncate font-mono text-[11px] text-subtle" {...tip(worktree.path)} data-orchestration-worktree-path="">
					{worktree.path}
				</p>
			)}

			{worktree?.diffStat && (
				<p className="font-mono text-[11px] leading-[1.45] whitespace-pre-wrap text-muted" data-orchestration-worktree-diffstat="">
					{worktree.diffStat}
				</p>
			)}

			{conflicts.length > 0 && (
				<div className="space-y-1 rounded-[4px] bg-yellow-soft/70 px-2.5 py-2" data-orchestration-conflict-files="">
					<div className="flex items-center gap-1.5 font-sans text-[11px] font-medium text-yellow">
						<AlertTriangle size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0" />
						<span className="tnum">
							Merge {conflicts.length === 1 ? "conflict" : "conflicts"} ({conflicts.length})
						</span>
					</div>
					<ul className="space-y-0.5">
						{conflicts.map((filePath) => (
							<li key={filePath} className="truncate font-mono text-[11px] text-ink" {...tip(filePath)}>
								{filePath}
							</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}

/**
 * Unified right detail drawer for inspecting Swarm cards, Workers, Herder runs/steps, and Council deliberations.
 * Supports live output streaming, worktree branch/conflict visualization, one-click Stop, and interactive Steer
 * for active ad-hoc and Swarm workers.
 */
export function OrchestrationInspector({
	selection,
	connected,
	onClose,
	onStopTask,
	onSteerWorker,
	onOrchestrationCommand,
	mutationMeta,
}: OrchestrationInspectorProps) {
	const api = useContext(ApiContext);
	const details = selectionDetails(selection);
	const targetKey = selectionKey(selection);
	const canStop = Boolean(onStopTask || onOrchestrationCommand);
	const stopBar = canStop ? getStopBarConfig(selection) : null;
	const canSteer = Boolean(details.steerableWorkerId && (onSteerWorker || onOrchestrationCommand));
	const readonlyNote = READONLY_NOTES[selection.kind];

	const [turns, setTurns] = useState<Turn[] | null>(null);
	const [loadingTurns, setLoadingTurns] = useState(false);
	const [stoppingKind, setStoppingKind] = useState<StopTaskTarget["kind"] | null>(null);
	const [stopStatus, setStopStatus] = useState<string>();
	const [stopError, setStopError] = useState<string>();
	const [steerDraft, setSteerDraft] = useState("");
	const [steering, setSteering] = useState(false);
	const [steerStatus, setSteerStatus] = useState<string>();
	const [steerError, setSteerError] = useState<string>();

	useEffect(() => {
		setStopStatus(undefined);
		setStopError(undefined);
		setSteerDraft("");
		setSteerStatus(undefined);
		setSteerError(undefined);
	}, [targetKey]);

	useEffect(() => {
		if (!details.sessionId || !api) {
			setTurns(null);
			setLoadingTurns(false);
			return;
		}
		let cancelled = false;
		setLoadingTurns(true);
		void api
			.turns(details.sessionId)
			.then((res) => !cancelled && setTurns(res.items))
			.catch(() => !cancelled && setTurns(null))
			.finally(() => !cancelled && setLoadingTurns(false));
		return () => {
			cancelled = true;
		};
	}, [api, details.sessionId]);

	const triggerStop = async (spec: StopButtonSpec) => {
		if (stoppingKind) return;
		const ledgerKey = stopTaskTargetKey(spec.target);
		if (mutationMeta?.stoppingTasks.has(ledgerKey)) return;
		setStoppingKind(spec.target.kind);
		setStopError(undefined);
		setStopStatus(undefined);
		try {
			if (onStopTask) {
				const res = await onStopTask(spec.target);
				const n = res.abortedIds?.length ?? 0;
				setStopStatus(res.stopped ? (n > 1 ? `Stopped ${n} tasks.` : "Stop signal delivered.") : "Task already finished.");
			} else if (onOrchestrationCommand) {
				await onOrchestrationCommand(spec.fallbackCommand);
				setStopStatus("Stop signal delivered.");
			}
		} catch (failure) {
			setStopError(errorMessage(failure));
		} finally {
			setStoppingKind(null);
		}
	};

	const submitSteer = async (event: FormEvent) => {
		event.preventDefault();
		const workerId = details.steerableWorkerId;
		const message = steerDraft.trim();
		if (!workerId || !message || !connected || steering) return;
		setSteering(true);
		setSteerError(undefined);
		setSteerStatus(undefined);
		try {
			if (onSteerWorker) {
				await onSteerWorker(workerId, message);
			} else if (onOrchestrationCommand) {
				await onOrchestrationCommand({ type: "orchestration", action: "worker_steer", workerId, message });
			}
			setSteerDraft("");
			setSteerStatus("Steering sent.");
		} catch (failure) {
			setSteerError(errorMessage(failure));
		} finally {
			setSteering(false);
		}
	};

	const hasControlsFooter = Boolean(stopBar || canSteer || readonlyNote || stopStatus || stopError || steerStatus || steerError);

	return (
		<aside
			role="region"
			aria-label={canSteer ? `Orchestration inspector: ${details.title}` : `Read-only inspector: ${details.title}`}
			data-orchestration-inspector=""
			data-descendant-inspector=""
			data-orchestration-kind={selection.kind}
			data-descendant-kind={legacyKindAttr(selection)}
			data-descendant-readonly={canSteer ? "false" : "true"}
			className="flex h-full w-full max-w-[420px] shrink-0 flex-col border-l border-line bg-[var(--ws-inset,var(--color-page))] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))]"
		>
			<header className="flex shrink-0 items-start justify-between gap-2 border-b border-line px-4 py-3">
				<div className="min-w-0 space-y-1">
					<div className="flex flex-wrap items-center gap-1.5 font-sans text-[11px] text-subtle">
						<span className="rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 font-medium text-muted">
							{details.badge}
						</span>
						{details.rolePill && (
							<span className="rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 font-mono text-[11px] text-muted">
								{details.rolePill}
							</span>
						)}
						{details.modelPill && (
							<span
								data-orchestration-model=""
								className="max-w-[160px] truncate rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 font-mono text-[11px] text-subtle"
								{...tip(details.modelPill)}
							>
								{details.modelPill}
							</span>
						)}
						{!canSteer && (
							<span className="inline-flex items-center gap-1">
								<Lock size={11} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
								<span>Read-only</span>
							</span>
						)}
						<span className="inline-flex items-center gap-1 text-ink" data-orchestration-status={details.status}>
							<span className={cx("size-1.5 rounded-full", statusDotClass(details.status))} aria-hidden="true" />
							<span>{details.status}</span>
						</span>
					</div>
					<h2 className="truncate font-sans text-[14px] font-semibold tracking-[-0.01em] text-ink" data-orchestration-title="" data-descendant-title="">
						{details.title}
					</h2>
				</div>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close inspector"
					data-orchestration-close=""
					data-descendant-close=""
					className="flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost"
				>
					<X size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
				</button>
			</header>

			<div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5 text-[13px] select-text" data-descendant-trajectory="">
				{details.cardNote && (
					<section className="space-y-1" aria-label="Card note" data-orchestration-card-note="">
						<h3 className="font-sans text-[12px] font-medium text-subtle">Card note</h3>
						<p className="rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-3 py-2 font-reading text-[13px] leading-[1.5] text-ink">
							{details.cardNote}
						</p>
					</section>
				)}

				{details.linkedWorker && (
					<section
						className="space-y-1.5 rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-3 py-2.5"
						aria-label="Linked worker"
						data-orchestration-linked-worker={details.linkedWorker.id}
					>
						<div className="flex items-center justify-between gap-2">
							<span className="inline-flex min-w-0 items-center gap-1.5 font-sans text-[12px] font-medium text-ink">
								<span className={cx("size-1.5 shrink-0 rounded-full", statusDotClass(details.linkedWorker.status))} aria-hidden="true" />
								<span className="truncate">{details.linkedWorker.role}</span>
							</span>
							<span className="shrink-0 font-sans text-[11px] text-subtle">{details.linkedWorker.status}</span>
						</div>
						{details.linkedWorker.activeTool && (
							<div className="flex items-center gap-1.5 font-mono text-[11px] text-muted" data-orchestration-active-tool="">
								<Wrench size={11} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0 text-subtle" />
								<span className="truncate">{details.linkedWorker.activeTool}</span>
							</div>
						)}
					</section>
				)}

				<WorktreePanel worktree={details.worktree} branchOnly={details.worktreeBranchOnly} />

				{details.meta.length > 0 && (
					<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 font-sans text-[12px]">
						{details.meta.map((item) => (
							<div key={item.label} className="contents">
								<dt className="text-subtle">{item.label}</dt>
								<dd className="min-w-0 truncate font-mono text-[12px] text-ink">{item.value}</dd>
							</div>
						))}
					</dl>
				)}

				{selection.kind === "herder_run" && (
					<MemberListSection
						ariaLabel="Run steps"
						heading="Steps"
						items={selection.run.steps.map((s) => ({
							id: s.stepId,
							label: s.label,
							status: s.status,
							...(s.worktreeBranch ? { branch: s.worktreeBranch } : {}),
						}))}
					/>
				)}
				{selection.kind === "council" && (
					<MemberListSection
						ariaLabel="Council advisors"
						heading="Advisors"
						items={selection.council.advisors.map((a) => ({ id: a.advisorId, label: a.label, status: a.status }))}
					/>
				)}

				{details.errorText && (
					<section className="space-y-1" aria-label="Worker error" data-orchestration-worker-error="">
						<h3 className="font-sans text-[12px] font-medium text-red">Error</h3>
						<pre className="max-h-48 overflow-auto rounded-[6px] bg-red-soft px-3 py-2 font-mono text-[12px] leading-[1.45] whitespace-pre-wrap text-red">
							{details.errorText}
						</pre>
					</section>
				)}

				{loadingTurns && (
					<p className="font-sans text-[12px] text-subtle" role="status">
						Loading trajectory…
					</p>
				)}

				{turns && turns.length > 0 ? (
					<div className="space-y-3" data-descendant-turns="" data-orchestration-output="">
						{turns.map((turn) => (
							<article key={turn.index} className="space-y-2 border-t border-line pt-3 first:border-t-0 first:pt-0">
								{turn.userText && (
									<div className="rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-3 py-2 font-reading text-[13px] leading-[1.5] text-ink">
										{turn.userText}
									</div>
								)}
								{turn.finalText && (
									<div className="font-reading text-[13px] leading-[1.55] text-ink">
										<Markdown text={turn.finalText} />
									</div>
								)}
								{turn.toolCalls > 0 && (
									<div className="font-sans text-[11px] text-subtle tnum">
										{turn.toolCalls} tool call{turn.toolCalls === 1 ? "" : "s"}
										{turn.toolErrors > 0 ? `, ${turn.toolErrors} error${turn.toolErrors === 1 ? "" : "s"}` : ""}
									</div>
								)}
							</article>
						))}
					</div>
				) : details.summary ? (
					<section className="space-y-1.5" aria-label="Latest output" data-orchestration-output="">
						<h3 className="font-sans text-[12px] font-medium text-subtle">Live output</h3>
						<div className="max-h-72 overflow-y-auto rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] p-3 font-reading text-[13px] leading-[1.5] text-ink">
							<Markdown text={details.summary} />
						</div>
					</section>
				) : !loadingTurns && !details.errorText ? (
					<p className="font-sans text-[12px] text-subtle">No trajectory entries recorded yet.</p>
				) : null}
			</div>

			{hasControlsFooter && (
				<footer className="shrink-0 space-y-2.5 border-t border-line bg-sidebar/45 px-4 py-3" data-orchestration-controls="">
					{canSteer && (
						<form onSubmit={(e) => void submitSteer(e)} className="space-y-1.5" data-orchestration-steer-form="">
							<div className="flex items-center gap-1.5">
								<input
									type="text"
									value={steerDraft}
									onChange={(e) => setSteerDraft(e.target.value)}
									disabled={!connected || steering}
									placeholder="Steer running worker…"
									aria-label="Steer running worker"
									data-orchestration-steer-input=""
									className="h-7 min-w-0 flex-1 rounded-[6px] border border-line-strong bg-raised px-2.5 font-sans text-[13px] text-ink outline-none placeholder:text-subtle focus:border-ink/40 disabled:opacity-45"
								/>
								<button
									type="submit"
									disabled={!connected || steering || steerDraft.trim().length === 0}
									aria-label="Send steering instruction"
									data-orchestration-steer-submit=""
									className={cx(BUTTON.primary, "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] px-2.5 font-sans text-[12px]")}
								>
									{steering ? (
										<WorkingRing size={11} />
									) : (
										<Send size={11} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0" />
									)}
									<span>{steering ? "Sending…" : "Steer"}</span>
								</button>
							</div>
							{steerStatus && (
								<p role="status" className="font-sans text-[11px] text-green" data-orchestration-steer-status="">
									{steerStatus}
								</p>
							)}
							{steerError && (
								<p role="alert" className="font-sans text-[11px] text-red" data-orchestration-steer-error="">
									{steerError}
								</p>
							)}
						</form>
					)}

					{stopBar && (
						<div className="space-y-1.5" data-descendant-stop-bar={stopBar.barKind}>
							<div className="flex flex-wrap items-center gap-2">
								{stopBar.buttons.map((btn) => {
									const ledgerPending = Boolean(mutationMeta?.stoppingTasks.has(stopTaskTargetKey(btn.target)));
									const busy = stoppingKind === btn.target.kind || ledgerPending;
									return (
										<button
											key={btn.target.kind}
											type="button"
											disabled={!connected || stoppingKind !== null || ledgerPending}
											aria-busy={busy || undefined}
											onClick={() => void triggerStop(btn)}
											data-stop-task={btn.target.kind}
											data-stop-target={btn.targetId}
											className={cx(BUTTON[btn.variant], "inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 font-sans text-[12px]")}
										>
											{busy ? <WorkingRing size={10} /> : <Square size={9} fill="currentColor" stroke="none" aria-hidden="true" />}
											<span>{busy ? btn.busyLabel : btn.idleLabel}</span>
										</button>
									);
								})}
							</div>
							<p className="font-sans text-[11px] leading-[1.4] text-subtle" {...(stopBar.noteAttr ? { [stopBar.noteAttr]: "" } : {})}>
								{stopBar.note}
							</p>
						</div>
					)}

					{readonlyNote && (
						<p className="font-sans text-[12px] leading-[1.4] text-subtle" {...{ [readonlyNote.attr]: "" }}>
							{readonlyNote.text}
						</p>
					)}

					{(stopStatus || stopError) && (
						<div className="font-sans text-[12px]">
							{stopStatus && (
								<p role="status" className="text-muted" data-stop-task-status="">
									{stopStatus}
								</p>
							)}
							{stopError && (
								<p role="alert" className="text-red" data-stop-task-error="">
									{stopError}
								</p>
							)}
						</div>
					)}
				</footer>
			)}
		</aside>
	);
}
