import { useContext, useEffect, useState } from "react";
import { Markdown } from "../../components/Markdown";
import { BUTTON, cx } from "../../components/ui";
import { ApiContext } from "../../lib/api";
import type { Turn } from "../../lib/types";
import type { AgentStopTaskResult, StopTaskTarget } from "../contract";
import type { DescendantSelection } from "./descendants";

export interface DescendantInspectorProps {
	selection: DescendantSelection;
	connected: boolean;
	onClose: () => void;
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
}

function CloseGlyph() {
	return (
		<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<path d="M18 6 6 18M6 6l12 12" />
		</svg>
	);
}

function StopGlyph() {
	return (
		<svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
			<rect x="3.5" y="3.5" width="9" height="9" rx="1.5" />
		</svg>
	);
}

function LockGlyph() {
	return (
		<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<rect x="4" y="11" width="16" height="10" rx="2" />
			<path d="M8 11V7a4 4 0 0 1 8 0v4" />
		</svg>
	);
}

function statusDotClass(status: string): string {
	const lower = status.toLowerCase();
	if (lower === "failed" || lower === "error") return "bg-red-glyph";
	if (lower === "done" || lower === "completed" || lower === "ok" || lower === "passed") return "bg-green-glyph";
	if (lower === "waiting" || lower === "waiting_input" || lower === "waiting_approval") return "bg-yellow-glyph";
	if (lower === "running" || lower === "working" || lower === "active" || lower === "launching" || lower === "deliberating") {
		return "bg-blue-glyph";
	}
	return "bg-subtle";
}

function selectionDetails(selection: DescendantSelection): {
	badge: string;
	title: string;
	status: string;
	sessionId?: string;
	summary?: string;
	meta: Array<{ label: string; value: string }>;
} {
	switch (selection.kind) {
		case "subagent": {
			const { node } = selection;
			const meta: Array<{ label: string; value: string }> = [];
			if (node.agentType) meta.push({ label: "Type", value: node.agentType });
			if (node.depth > 0) meta.push({ label: "Depth", value: String(node.depth + 1) });
			if (node.model) meta.push({ label: "Model", value: node.model });
			if (node.activeTool) meta.push({ label: "Active tool", value: node.activeTool });
			if (node.sessionId) meta.push({ label: "Session", value: node.sessionId });
			return {
				badge: "Subagent",
				title: node.label,
				status: node.status,
				...(node.sessionId ? { sessionId: node.sessionId } : {}),
				...(node.output || node.description ? { summary: node.output ?? node.description } : {}),
				meta,
			};
		}
		case "herder_run": {
			const { run } = selection;
			const meta: Array<{ label: string; value: string }> = [{ label: "Run", value: run.runId }];
			if (run.completedSteps !== undefined && run.totalSteps !== undefined) {
				meta.push({ label: "Progress", value: `${run.completedSteps}/${run.totalSteps} steps` });
			}
			return {
				badge: "Herder Run",
				title: run.title,
				status: run.status,
				meta,
			};
		}
		case "herder_step": {
			const { run, step } = selection;
			const meta: Array<{ label: string; value: string }> = [
				{ label: "Run", value: run.title },
				{ label: "Step", value: step.stepId },
			];
			if (step.role) meta.push({ label: "Role", value: step.role });
			if (step.attempt !== undefined) meta.push({ label: "Attempt", value: String(step.attempt) });
			if (step.sessionId) meta.push({ label: "Session", value: step.sessionId });
			return {
				badge: "Herder Step",
				title: step.label,
				status: step.status,
				...(step.sessionId ? { sessionId: step.sessionId } : {}),
				...(step.summary ? { summary: step.summary } : {}),
				meta,
			};
		}
		case "council": {
			const { council } = selection;
			const meta: Array<{ label: string; value: string }> = [
				{ label: "Council", value: council.councilId },
				{ label: "Advisors", value: String(council.advisors.length) },
			];
			if (council.phase) meta.push({ label: "Phase", value: council.phase });
			return {
				badge: "Council",
				title: council.title,
				status: council.status,
				meta,
			};
		}
		case "council_advisor": {
			const { council, advisor } = selection;
			const meta: Array<{ label: string; value: string }> = [{ label: "Council", value: council.title }];
			if (advisor.role) meta.push({ label: "Role", value: advisor.role });
			if (advisor.model) meta.push({ label: "Model", value: advisor.model });
			if (advisor.sessionId) meta.push({ label: "Session", value: advisor.sessionId });
			return {
				badge: "Council Advisor",
				title: advisor.label,
				status: advisor.status,
				...(advisor.sessionId ? { sessionId: advisor.sessionId } : {}),
				...(advisor.summary ? { summary: advisor.summary } : {}),
				meta,
			};
		}
	}
}

/**
 * RFC-008 Read-Only Descendant Trajectory Inspector.
 *
 * Opens in-place for any nested Subagent (at any depth), Herder run/step, or Council deliberation/advisor.
 * Strictly read-only (ZERO prompt composer) and exposes typed Stop controls ONLY at runtime-supported boundaries:
 * - Subagent -> `agent.stopTask { kind: "subagent", subagentId }` (cancels full subtree)
 * - Herder launch / run -> `agent.stopTask { kind: "herder_launch" | "herder_run", runId }` (NO per-step Stop button)
 * - Council deliberation -> `agent.stopTask { kind: "council", councilId }` (NO per-advisor Stop button)
 */
export function DescendantInspector({ selection, connected, onClose, onStopTask }: DescendantInspectorProps) {
	const api = useContext(ApiContext);
	const details = selectionDetails(selection);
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
		const sessionId = details.sessionId;
		if (!sessionId || !api) {
			setTurns(null);
			setLoadingTurns(false);
			return;
		}
		let cancelled = false;
		setLoadingTurns(true);
		void api
			.turns(sessionId)
			.then((res) => {
				if (!cancelled) setTurns(res.items);
			})
			.catch(() => {
				if (!cancelled) setTurns(null);
			})
			.finally(() => {
				if (!cancelled) setLoadingTurns(false);
			});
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
			const abortedCount = res.abortedIds?.length ?? 0;
			setStopStatus(
				res.stopped
					? abortedCount > 1
						? `Stopped ${abortedCount} tasks.`
						: "Stop signal delivered."
					: "Task already finished.",
			);
		} catch (failure) {
			setStopError(failure instanceof Error ? failure.message : String(failure));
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
						<span className="rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 font-medium text-muted">
							{details.badge}
						</span>
						<span className="inline-flex items-center gap-1">
							<LockGlyph />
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
				<button
					type="button"
					onClick={onClose}
					aria-label="Close inspector"
					data-descendant-close=""
					className="flex size-7 shrink-0 items-center justify-center rounded-[6px] ws-ghost"
				>
					<CloseGlyph />
				</button>
			</header>

			{/* Typed Stop controls matching exact runtime scope */}
			{selection.kind === "subagent" && selection.node.running && onStopTask && (
				<div className="shrink-0 space-y-1.5 border-b border-line bg-sidebar/50 px-4 py-2.5" data-descendant-stop-bar="subagent">
					<div className="flex items-center justify-between gap-2">
						<button
							type="button"
							disabled={!connected || stoppingKind !== null}
							onClick={() => void triggerStop({ kind: "subagent", subagentId: selection.node.subagentId })}
							data-stop-task="subagent"
							data-stop-target={selection.node.subagentId}
							className={cx(BUTTON.danger, "inline-flex h-7 items-center gap-1.5 px-2.5 text-[12px]")}
						>
							<StopGlyph />
							<span>{stoppingKind === "subagent" ? "Stopping…" : "Stop Subagent"}</span>
						</button>
					</div>
					<p className="text-[11px] leading-[1.4] text-subtle" data-subtree-cancel-label="">
						Stops this subagent and all nested child subagents.
					</p>
				</div>
			)}

			{selection.kind === "herder_run" && selection.run.running && onStopTask && (
				<div className="shrink-0 space-y-1.5 border-b border-line bg-sidebar/50 px-4 py-2.5" data-descendant-stop-bar="herder">
					<div className="flex flex-wrap items-center gap-2">
						{selection.run.launchActive && (
							<button
								type="button"
								disabled={!connected || stoppingKind !== null}
								onClick={() => void triggerStop({ kind: "herder_launch", runId: selection.run.runId })}
								data-stop-task="herder_launch"
								data-stop-target={selection.run.runId}
								className={cx(BUTTON.secondary, "inline-flex h-7 items-center gap-1.5 px-2.5 text-[12px]")}
							>
								<StopGlyph />
								<span>{stoppingKind === "herder_launch" ? "Stopping…" : "Stop Launch"}</span>
							</button>
						)}
						<button
							type="button"
							disabled={!connected || stoppingKind !== null}
							onClick={() => void triggerStop({ kind: "herder_run", runId: selection.run.runId })}
							data-stop-task="herder_run"
							data-stop-target={selection.run.runId}
							className={cx(BUTTON.danger, "inline-flex h-7 items-center gap-1.5 px-2.5 text-[12px]")}
						>
							<StopGlyph />
							<span>{stoppingKind === "herder_run" ? "Aborting…" : "Abort Run"}</span>
						</button>
					</div>
					<p className="text-[11px] leading-[1.4] text-subtle">
						Cancels the Herder run at the orchestration level.
					</p>
				</div>
			)}

			{selection.kind === "herder_step" && (
				<div className="shrink-0 border-b border-line bg-sidebar/40 px-4 py-2 text-[11.5px] text-subtle" data-herder-step-readonly-note="">
					Individual Herder steps are read-only and cannot be stopped separately. Stop or abort from the parent Herder run.
				</div>
			)}

			{selection.kind === "council" && selection.council.running && onStopTask && (
				<div className="shrink-0 space-y-1.5 border-b border-line bg-sidebar/50 px-4 py-2.5" data-descendant-stop-bar="council">
					<button
						type="button"
						disabled={!connected || stoppingKind !== null}
						onClick={() => void triggerStop({ kind: "council", councilId: selection.council.councilId })}
						data-stop-task="council"
						data-stop-target={selection.council.councilId}
						className={cx(BUTTON.danger, "inline-flex h-7 items-center gap-1.5 px-2.5 text-[12px]")}
					>
						<StopGlyph />
						<span>{stoppingKind === "council" ? "Stopping…" : "Stop Council"}</span>
					</button>
					<p className="text-[11px] leading-[1.4] text-subtle">
						Stops the active council deliberation and all participating advisors.
					</p>
				</div>
			)}

			{selection.kind === "council_advisor" && (
				<div className="shrink-0 border-b border-line bg-sidebar/40 px-4 py-2 text-[11.5px] text-subtle" data-council-advisor-readonly-note="">
					Individual council advisors are read-only. Stop the deliberation from the Council header.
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

				{selection.kind === "herder_run" && selection.run.steps.length > 0 && (
					<section className="space-y-1.5" aria-label="Run steps">
						<h3 className="text-[11.5px] font-medium text-subtle">Steps</h3>
						<ul className="space-y-1">
							{selection.run.steps.map((step) => (
								<li key={step.stepId} className="flex items-center justify-between gap-2 rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-2.5 py-1.5 text-[12px]">
									<span className="inline-flex min-w-0 items-center gap-1.5">
										<span className={cx("size-[5px] shrink-0 rounded-full", statusDotClass(step.status))} aria-hidden="true" />
										<span className="truncate text-ink">{step.label}</span>
									</span>
									<span className="shrink-0 text-[11px] text-subtle">{step.status}</span>
								</li>
							))}
						</ul>
					</section>
				)}

				{selection.kind === "council" && selection.council.advisors.length > 0 && (
					<section className="space-y-1.5" aria-label="Council advisors">
						<h3 className="text-[11.5px] font-medium text-subtle">Advisors</h3>
						<ul className="space-y-1">
							{selection.council.advisors.map((advisor) => (
								<li key={advisor.advisorId} className="flex items-center justify-between gap-2 rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-2.5 py-1.5 text-[12px]">
									<span className="inline-flex min-w-0 items-center gap-1.5">
										<span className={cx("size-[5px] shrink-0 rounded-full", statusDotClass(advisor.status))} aria-hidden="true" />
										<span className="truncate text-ink">{advisor.label}</span>
									</span>
									<span className="shrink-0 text-[11px] text-subtle">{advisor.status}</span>
								</li>
							))}
						</ul>
					</section>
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
								{turn.userText && (
									<div className="rounded-[10px] bg-[var(--ws-subtle,var(--color-soft))] px-3 py-2 text-[12.5px] leading-[1.5] text-ink">
										{turn.userText}
									</div>
								)}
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
