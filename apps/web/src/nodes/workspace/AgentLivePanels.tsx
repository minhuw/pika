import { useState } from "react";
import { Icon } from "../../components/icons";
import { cx, Pill } from "../../components/ui";
import { sanitize } from "../contract";

export interface AgentLivePanelsProps {
	subagentsTelemetry?: Record<string, unknown>;
	herderRuns?: Readonly<Record<string, Record<string, unknown>>>;
	processes?: readonly Record<string, unknown>[];
}

type PanelTab = "subagents" | "herder" | "processes";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asArray(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is Record<string, unknown> => asRecord(item) !== undefined);
}

function strOf(obj: Record<string, unknown>, ...keys: string[]): string {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) return sanitize(value.trim());
	}
	return "";
}

function numOf(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return undefined;
}

/**
 * RFC-004 §3.4 live Workspace telemetry panels fed by `agent.event`:
 * - Subagent Tree (`subagents_telemetry`)
 * - Herder progress (`herder_run`)
 * - Processes Drawer (`processes_state`)
 */
export function AgentLivePanels({ subagentsTelemetry, herderRuns = {}, processes = [] }: AgentLivePanelsProps) {
	const subagentNodes = subagentsTelemetry
		? asArray(subagentsTelemetry.agents ?? subagentsTelemetry.nodes ?? subagentsTelemetry.children ?? subagentsTelemetry.items)
		: [];
	const herderEntries = Object.entries(herderRuns);
	const hasSubagents = Boolean(subagentsTelemetry) && (subagentNodes.length > 0 || Object.keys(subagentsTelemetry ?? {}).length > 0);
	const hasHerder = herderEntries.length > 0;
	const hasProcesses = processes.length > 0;

	const defaultTab: PanelTab = hasSubagents ? "subagents" : hasHerder ? "herder" : "processes";
	const [openTab, setOpenTab] = useState<PanelTab | null>(null);

	if (!hasSubagents && !hasHerder && !hasProcesses) return null;

	const activeTab = openTab;
	const toggle = (tab: PanelTab) => setOpenTab((current) => (current === tab ? null : tab));

	return (
		<section className="shrink-0 border-t border-line bg-sidebar/60 text-[12px]" aria-label="Agent live panels" data-agent-live-panels="">
			<div className="flex flex-wrap items-center gap-1.5 px-3 py-1.5">
				{hasSubagents && (
					<button
						type="button"
						onClick={() => toggle("subagents")}
						aria-expanded={activeTab === "subagents"}
						className={cx(
							"inline-flex h-6 items-center gap-1.5 rounded-[4px] border px-2 text-[11.5px] font-medium transition-colors",
							activeTab === "subagents"
								? "border-accent bg-accent-soft text-ink"
								: "border-line bg-page text-muted hover:text-ink",
						)}
						data-panel-toggle="subagents"
					>
						<Icon name="children" size={12} />
						Subagent Tree
						<span className="tnum text-subtle">{subagentNodes.length || 1}</span>
					</button>
				)}
				{hasHerder && (
					<button
						type="button"
						onClick={() => toggle("herder")}
						aria-expanded={activeTab === "herder"}
						className={cx(
							"inline-flex h-6 items-center gap-1.5 rounded-[4px] border px-2 text-[11.5px] font-medium transition-colors",
							activeTab === "herder"
								? "border-accent bg-accent-soft text-ink"
								: "border-line bg-page text-muted hover:text-ink",
						)}
						data-panel-toggle="herder"
					>
						<Icon name="herder" size={12} />
						Herder Progress
						<span className="tnum text-subtle">{herderEntries.length}</span>
					</button>
				)}
				{hasProcesses && (
					<button
						type="button"
						onClick={() => toggle("processes")}
						aria-expanded={activeTab === "processes"}
						className={cx(
							"inline-flex h-6 items-center gap-1.5 rounded-[4px] border px-2 text-[11.5px] font-medium transition-colors",
							activeTab === "processes"
								? "border-accent bg-accent-soft text-ink"
								: "border-line bg-page text-muted hover:text-ink",
						)}
						data-panel-toggle="processes"
					>
						<Icon name="terminal" size={12} />
						Processes
						<span className="tnum text-subtle">{processes.length}</span>
					</button>
				)}
				{!activeTab && (
					<button
						type="button"
						onClick={() => setOpenTab(defaultTab)}
						className="ml-auto text-[11px] text-subtle hover:text-ink"
					>
						Expand
					</button>
				)}
			</div>

			{activeTab === "subagents" && subagentsTelemetry && (
				<div className="max-h-48 overflow-y-auto border-t border-line bg-page px-3 py-2" data-subagent-tree-panel="">
					{subagentNodes.length > 0 ? (
						<ul className="space-y-1.5">
							{subagentNodes.map((node, idx) => {
								const id = strOf(node, "agentId", "id", "sessionId") || `sub-${idx}`;
								const label = strOf(node, "name", "description", "agentType", "role") || id;
								const state = strOf(node, "state", "status", "runState") || "running";
								const model = strOf(node, "model");
								return (
									<li key={id} className="flex items-center gap-2 rounded-sm border border-line bg-raised px-2.5 py-1" data-subagent-node={id}>
										<span className="min-w-0 flex-1 truncate font-medium text-ink">{label}</span>
										{model && <span className="font-mono text-[11px] text-subtle">{model}</span>}
										<Pill tone={state === "failed" || state === "error" ? "red" : state === "done" || state === "completed" ? "green" : "accent"}>
											{state}
										</Pill>
									</li>
								);
							})}
						</ul>
					) : (
						<pre className="overflow-x-auto font-mono text-[11px] text-muted">{JSON.stringify(subagentsTelemetry, null, 2)}</pre>
					)}
				</div>
			)}

			{activeTab === "herder" && (
				<div className="max-h-48 space-y-2 overflow-y-auto border-t border-line bg-page px-3 py-2" data-herder-progress-panel="">
					{herderEntries.map(([runId, payload]) => {
						const title = strOf(payload, "title", "goal", "phase") || runId;
						const status = strOf(payload, "status", "state") || "running";
						const completed = numOf(payload, "completedSteps", "completed");
						const total = numOf(payload, "totalSteps", "total");
						const steps = asArray(payload.steps);
						return (
							<div key={runId} className="rounded-sm border border-line bg-raised px-2.5 py-2" data-herder-run-card={runId}>
								<div className="flex items-center gap-2">
									<span className="font-medium text-ink">{title}</span>
									<span className="font-mono text-[11px] text-subtle">{runId}</span>
									<Pill tone={status === "failed" ? "red" : status === "done" || status === "completed" ? "green" : "accent"}>{status}</Pill>
									{completed !== undefined && total !== undefined && (
										<span className="ml-auto tnum text-[11px] text-muted">
											{completed}/{total} steps
										</span>
									)}
								</div>
								{steps.length > 0 && (
									<ul className="mt-1.5 space-y-1">
										{steps.map((step, i) => {
											const sid = strOf(step, "id", "key") || `step-${i}`;
											const sLabel = strOf(step, "label", "task", "role") || sid;
											const sStatus = strOf(step, "status") || "pending";
											return (
												<li key={sid} className="flex items-center justify-between text-[11.5px] text-muted">
													<span className="truncate">{sLabel}</span>
													<span className="font-mono text-[11px]">{sStatus}</span>
												</li>
											);
										})}
									</ul>
								)}
							</div>
						);
					})}
				</div>
			)}

			{activeTab === "processes" && (
				<div className="max-h-48 overflow-y-auto border-t border-line bg-page px-3 py-2" data-processes-drawer="">
					<table className="w-full border-collapse text-[11.5px]">
						<thead>
							<tr className="border-b border-line text-left text-subtle">
								<th className="py-1 pr-2 font-medium">Process</th>
								<th className="py-1 pr-2 font-medium">Kind</th>
								<th className="py-1 pr-2 font-medium">PID</th>
								<th className="py-1 font-medium">Status</th>
							</tr>
						</thead>
						<tbody>
							{processes.map((proc, idx) => {
								const id = strOf(proc, "id", "name") || `proc-${idx}`;
								const label = strOf(proc, "name", "command", "label") || id;
								const kind = strOf(proc, "kind") || "job";
								const pid = numOf(proc, "pid");
								const status = strOf(proc, "status", "state") || "running";
								return (
									<tr key={id} className="border-b border-line/60 last:border-b-0" data-process-row={id}>
										<td className="py-1 pr-2 font-mono text-ink">{label}</td>
										<td className="py-1 pr-2 text-muted">{kind}</td>
										<td className="py-1 pr-2 tnum text-muted">{pid ?? "—"}</td>
										<td className="py-1">
											<Pill tone={status === "exited" || status === "stopped" ? "neutral" : status === "failed" ? "red" : "green"}>{status}</Pill>
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
		</section>
	);
}
