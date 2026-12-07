import { Lock, Square, X } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { Markdown } from "../../components/Markdown";
import { BUTTON, cx } from "../../components/ui";
import { ApiContext } from "../../lib/api";
import type { Turn } from "../../lib/types";
import type { AgentStopTaskResult, StopTaskTarget } from "../contract";
import type { DescendantSelection } from "./descendants";
import { errorMessage } from "./threadCanvasHooks";

export interface DescendantInspectorProps {
	selection: DescendantSelection;
	connected: boolean;
	onClose: () => void;
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
}

const RED_STATUSES = new Set(["failed", "error"]);
const GREEN_STATUSES = new Set(["done", "completed", "ok", "passed"]);
const YELLOW_STATUSES = new Set(["waiting", "waiting_input", "waiting_approval"]);
const BLUE_STATUSES = new Set(["running", "working", "active", "launching", "deliberating"]);

function statusDotClass(status: string): string {
	const l = status.toLowerCase();
	return RED_STATUSES.has(l) ? "bg-red-glyph" : GREEN_STATUSES.has(l) ? "bg-green-glyph" : YELLOW_STATUSES.has(l) ? "bg-yellow-glyph" : BLUE_STATUSES.has(l) ? "bg-blue-glyph" : "bg-subtle";
}

const metaRows = (pairs: readonly [string, string | undefined][]) =>
	pairs.filter((p): p is [string, string] => Boolean(p[1])).map(([label, value]) => ({ label, value }));

function selectionDetails(selection: DescendantSelection) {
	switch (selection.kind) {
		case "subagent": {
			const { node } = selection;
			return {
				badge: "Subagent",
				title: node.label,
				status: node.status,
				...(node.sessionId ? { sessionId: node.sessionId } : {}),
				...(node.output || node.description ? { summary: node.output ?? node.description } : {}),
				meta: metaRows([["Type", node.agentType], ["Depth", node.depth > 0 ? String(node.depth + 1) : undefined], ["Model", node.model], ["Active tool", node.activeTool], ["Session", node.sessionId]]),
			};
		}
		case "herder_run": {
			const { run } = selection;
			return {
				badge: "Herder Run",
				title: run.title,
				status: run.status,
				meta: metaRows([["Run", run.runId], ["Progress", run.completedSteps !== undefined && run.totalSteps !== undefined ? `${run.completedSteps}/${run.totalSteps} steps` : undefined]]),
			};
		}
		case "herder_step": {
			const { run, step } = selection;
			return {
				badge: "Herder Step",
				title: step.label,
				status: step.status,
				...(step.sessionId ? { sessionId: step.sessionId } : {}),
				...(step.summary ? { summary: step.summary } : {}),
				meta: metaRows([["Run", run.title], ["Step", step.stepId], ["Role", step.role], ["Attempt", step.attempt !== undefined ? String(step.attempt) : undefined], ["Session", step.sessionId]]),
			};
		}
		case "council": {
			const { council } = selection;
			return {
				badge: "Council",
				title: council.title,
				status: council.status,
				meta: metaRows([["Council", council.councilId], ["Advisors", String(council.advisors.length)], ["Phase", council.phase]]),
			};
		}
		case "council_advisor": {
			const { council, advisor } = selection;
			return {
				badge: "Council Advisor",
				title: advisor.label,
				status: advisor.status,
				...(advisor.sessionId ? { sessionId: advisor.sessionId } : {}),
				...(advisor.summary ? { summary: advisor.summary } : {}),
				meta: metaRows([["Council", council.title], ["Role", advisor.role], ["Model", advisor.model], ["Session", advisor.sessionId]]),
			};
		}
	}
}

interface StopBarConfig {
	barKind: "subagent" | "herder" | "council";
	note: string;
	noteAttr?: string;
	buttons: Array<{ target: StopTaskTarget; targetId: string; variant: "danger" | "secondary"; busyLabel: string; idleLabel: string }>;
}

function getStopBarConfig(selection: DescendantSelection): StopBarConfig | null {
	if (selection.kind === "subagent" && selection.node.running) {
		return {
			barKind: "subagent",
			note: "Stops this subagent and all nested child subagents.",
			noteAttr: "data-subtree-cancel-label",
			buttons: [{ target: { kind: "subagent", subagentId: selection.node.subagentId }, targetId: selection.node.subagentId, variant: "danger", busyLabel: "Stopping…", idleLabel: "Stop Subagent" }],
		};
	}
	if (selection.kind === "herder_run" && selection.run.running) {
		return {
			barKind: "herder",
			note: "Cancels the Herder run at the orchestration level.",
			buttons: [
				...(selection.run.launchActive
					? [{ target: { kind: "herder_launch" as const, runId: selection.run.runId }, targetId: selection.run.runId, variant: "secondary" as const, busyLabel: "Stopping…", idleLabel: "Stop Launch" }]
					: []),
				{ target: { kind: "herder_run", runId: selection.run.runId }, targetId: selection.run.runId, variant: "danger", busyLabel: "Aborting…", idleLabel: "Abort Run" },
			],
		};
	}
	if (selection.kind === "council" && selection.council.running) {
		return {
			barKind: "council",
			note: "Stops the active council deliberation and all participating advisors.",
			buttons: [{ target: { kind: "council", councilId: selection.council.councilId }, targetId: selection.council.councilId, variant: "danger", busyLabel: "Stopping…", idleLabel: "Stop Council" }],
		};
	}
	return null;
}

const READONLY_NOTES: Partial<Record<DescendantSelection["kind"], { attr: string; text: string }>> = {
	herder_step: { attr: "data-herder-step-readonly-note", text: "Individual Herder steps are read-only and cannot be stopped separately. Stop or abort from the parent Herder run." },
	council_advisor: { attr: "data-council-advisor-readonly-note", text: "Individual council advisors are read-only. Stop the deliberation from the Council header." },
};

function DescendantMemberSection({ ariaLabel, heading, items }: { ariaLabel: string; heading: string; items: readonly { id: string; label: string; status: string }[] }) {
	if (items.length === 0) return null;
	return (
		<section className="space-y-1.5" aria-label={ariaLabel}>
			<h3 className="text-[11.5px] font-medium text-subtle">{heading}</h3>
			<ul className="space-y-1">
				{items.map((item) => (
					<li key={item.id} className="flex items-center justify-between gap-2 rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-2.5 py-1.5 text-[12px]">
						<span className="inline-flex min-w-0 items-center gap-1.5">
							<span className={cx("size-[5px] shrink-0 rounded-full", statusDotClass(item.status))} aria-hidden="true" />
							<span className="truncate text-ink">{item.label}</span>
						</span>
						<span className="shrink-0 text-[11px] text-subtle">{item.status}</span>
					</li>
				))}
			</ul>
		</section>
	);
}

export function DescendantInspector({ selection, connected, onClose, onStopTask }: DescendantInspectorProps) {
	const api = useContext(ApiContext);
	const details = selectionDetails(selection);
	const stopBar = onStopTask ? getStopBarConfig(selection) : null;
	const readonlyNote = READONLY_NOTES[selection.kind];
	const [turns, setTurns] = useState<Turn[] | null>(null);
	const [loadingTurns, setLoadingTurns] = useState(false);
	const [stoppingKind, setStoppingKind] = useState<StopTaskTarget["kind"] | null>(null);
	const [stopStatus, setStopStatus] = useState<string>();
	const [stopError, setStopError] = useState<string>();

	useEffect(() => {
		setStopStatus(undefined);
		setStopError(undefined);
	}, [selection]);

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

	const triggerStop = async (target: StopTaskTarget) => {
		if (!onStopTask || stoppingKind) return;
		setStoppingKind(target.kind);
		setStopError(undefined);
		setStopStatus(undefined);
		try {
			const res = await onStopTask(target);
			const n = res.abortedIds?.length ?? 0;
			setStopStatus(res.stopped ? (n > 1 ? `Stopped ${n} tasks.` : "Stop signal delivered.") : "Task already finished.");
		} catch (failure) {
			setStopError(errorMessage(failure));
		} finally {
			setStoppingKind(null);
		}
	};

	return (
		<aside
			role="region"
			aria-label={`Read-only inspector: ${details.title}`}
			data-descendant-inspector=""
			data-descendant-kind={selection.kind}
			data-descendant-readonly="true"
			className="flex h-full w-full max-w-[420px] shrink-0 flex-col border-l border-line bg-[var(--ws-inset,var(--color-page))] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))]"
		>
			<header className="flex shrink-0 items-start justify-between gap-2 border-b border-line px-4 py-3">
				<div className="min-w-0 space-y-1">
					<div className="flex flex-wrap items-center gap-1.5 text-[11px] text-subtle">
						<span className="rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 font-medium text-muted">{details.badge}</span>
						<span className="inline-flex items-center gap-1">
							<Lock size={11} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
							<span>Read-only</span>
						</span>
						<span className="inline-flex items-center gap-1 text-ink">
							<span className={cx("size-[6px] rounded-full", statusDotClass(details.status))} aria-hidden="true" />
							<span>{details.status}</span>
						</span>
					</div>
					<h2 className="truncate text-[13.5px] font-semibold text-ink" data-descendant-title="">
						{details.title}
					</h2>
				</div>
				<button type="button" onClick={onClose} aria-label="Close inspector" data-descendant-close="" className="flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost">
					<X size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
				</button>
			</header>

			{stopBar && (
				<div className="shrink-0 space-y-1.5 border-b border-line bg-sidebar/50 px-4 py-2.5" data-descendant-stop-bar={stopBar.barKind}>
					<div className="flex flex-wrap items-center gap-2">
						{stopBar.buttons.map((btn) => (
							<button
								key={btn.target.kind}
								type="button"
								disabled={!connected || stoppingKind !== null}
								onClick={() => void triggerStop(btn.target)}
								data-stop-task={btn.target.kind}
								data-stop-target={btn.targetId}
								className={cx(BUTTON[btn.variant], "inline-flex h-7 items-center gap-1.5 px-2.5 text-[12px]")}
							>
								<Square size={9} fill="currentColor" stroke="none" aria-hidden="true" />
								<span>{stoppingKind === btn.target.kind ? btn.busyLabel : btn.idleLabel}</span>
							</button>
						))}
					</div>
					<p className="text-[11px] leading-[1.4] text-subtle" {...(stopBar.noteAttr ? { [stopBar.noteAttr]: "" } : {})}>
						{stopBar.note}
					</p>
				</div>
			)}

			{readonlyNote && (
				<div className="shrink-0 border-b border-line bg-sidebar/40 px-4 py-2 text-[11.5px] text-subtle" {...{ [readonlyNote.attr]: "" }}>
					{readonlyNote.text}
				</div>
			)}

			{(stopStatus || stopError) && (
				<div className="shrink-0 border-b border-line px-4 py-2 text-[12px]">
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

			<div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5 text-[12.5px] select-text" data-descendant-trajectory="">
				{details.meta.length > 0 && (
					<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-[12px]">
						{details.meta.map((item) => (
							<div key={item.label} className="contents">
								<dt className="text-subtle">{item.label}</dt>
								<dd className="min-w-0 truncate font-mono text-[11.5px] text-ink">{item.value}</dd>
							</div>
						))}
					</dl>
				)}

				{selection.kind === "herder_run" && (
					<DescendantMemberSection ariaLabel="Run steps" heading="Steps" items={selection.run.steps.map((s) => ({ id: s.stepId, label: s.label, status: s.status }))} />
				)}
				{selection.kind === "council" && (
					<DescendantMemberSection ariaLabel="Council advisors" heading="Advisors" items={selection.council.advisors.map((a) => ({ id: a.advisorId, label: a.label, status: a.status }))} />
				)}

				{loadingTurns && (
					<p className="text-[12px] text-subtle" role="status">
						Loading trajectory…
					</p>
				)}

				{turns && turns.length > 0 ? (
					<div className="space-y-3" data-descendant-turns="">
						{turns.map((turn) => (
							<article key={turn.index} className="space-y-2 border-t border-line pt-3 first:border-t-0 first:pt-0">
								{turn.userText && <div className="rounded-[10px] bg-[var(--ws-subtle,var(--color-soft))] px-3 py-2 text-[12.5px] leading-[1.5] text-ink">{turn.userText}</div>}
								{turn.finalText && (
									<div className="text-[12.5px] leading-[1.55] text-ink">
										<Markdown text={turn.finalText} />
									</div>
								)}
								{turn.toolCalls > 0 && (
									<div className="text-[11px] text-subtle">
										{turn.toolCalls} tool call{turn.toolCalls === 1 ? "" : "s"}
										{turn.toolErrors > 0 ? ` · ${turn.toolErrors} error${turn.toolErrors === 1 ? "" : "s"}` : ""}
									</div>
								)}
							</article>
						))}
					</div>
				) : details.summary ? (
					<div className="space-y-1.5">
						<h3 className="text-[11.5px] font-medium text-subtle">Latest output</h3>
						<div className="rounded-[8px] bg-[var(--ws-subtle,var(--color-soft))] p-3 text-[12.5px] leading-[1.5] text-ink">
							<Markdown text={details.summary} />
						</div>
					</div>
				) : !loadingTurns ? (
					<p className="text-[12px] text-subtle">No trajectory entries recorded yet.</p>
				) : null}
			</div>
		</aside>
	);
}
