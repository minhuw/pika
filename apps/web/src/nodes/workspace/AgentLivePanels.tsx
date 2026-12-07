import { useState } from "react";
import { Icon, type IconName } from "../../components/icons";
import { cx, Pill } from "../../components/ui";
import { sanitize } from "../contract";

export interface AgentLivePanelsProps {
	subagentsTelemetry?: Record<string, unknown>;
	herderRuns?: Readonly<Record<string, Record<string, unknown>>>;
	processes?: readonly Record<string, unknown>[];
}

type PanelTab = "subagents" | "herder" | "processes";

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const asArray = (v: unknown): Record<string, unknown>[] =>
	Array.isArray(v) ? v.filter((i): i is Record<string, unknown> => asRecord(i) !== undefined) : [];
const strOf = (obj: Record<string, unknown>, ...keys: string[]) => {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "string" && v.trim()) return sanitize(v.trim());
	}
	return "";
};
const numOf = (obj: Record<string, unknown>, ...keys: string[]) => {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "number" && Number.isFinite(v)) return v;
	}
	return undefined;
};

export function AgentLivePanels({ subagentsTelemetry, herderRuns = {}, processes = [] }: AgentLivePanelsProps) {
	const subagentNodes = subagentsTelemetry
		? asArray(subagentsTelemetry.agents ?? subagentsTelemetry.nodes ?? subagentsTelemetry.children ?? subagentsTelemetry.items)
		: [];
	const herderEntries = Object.entries(herderRuns);
	const tabs: Array<{ id: PanelTab; icon: IconName; label: string; count: number }> = [
		...(subagentsTelemetry && (subagentNodes.length > 0 || Object.keys(subagentsTelemetry).length > 0)
			? [{ id: "subagents" as const, icon: "children" as const, label: "Subagent Tree", count: subagentNodes.length || 1 }]
			: []),
		...(herderEntries.length > 0 ? [{ id: "herder" as const, icon: "herder" as const, label: "Herder Progress", count: herderEntries.length }] : []),
		...(processes.length > 0 ? [{ id: "processes" as const, icon: "terminal" as const, label: "Processes", count: processes.length }] : []),
	];
	const [openTab, setOpenTab] = useState<PanelTab | null>(null);

	if (tabs.length === 0) return null;

	return (
		<section className="shrink-0 border-t border-line bg-sidebar/60 text-[12px]" aria-label="Agent live panels" data-agent-live-panels="">
			<div className="flex flex-wrap items-center gap-1.5 px-3 py-1.5">
				{tabs.map((tab) => (
					<button
						key={tab.id}
						type="button"
						onClick={() => setOpenTab((cur) => (cur === tab.id ? null : tab.id))}
						aria-expanded={openTab === tab.id}
						className={cx(
							"inline-flex h-6 items-center gap-1.5 rounded-[4px] border px-2 text-[11.5px] font-medium transition-colors",
							openTab === tab.id ? "border-accent bg-accent-soft text-ink" : "border-line bg-page text-muted hover:text-ink",
						)}
						data-panel-toggle={tab.id}
					>
						<Icon name={tab.icon} size={12} />
						{tab.label}
						<span className="tnum text-subtle">{tab.count}</span>
					</button>
				))}
				{!openTab && (
					<button type="button" onClick={() => setOpenTab(tabs[0]!.id)} className="ml-auto text-[11px] text-subtle hover:text-ink">
						Expand
					</button>
				)}
			</div>

			{openTab === "subagents" && subagentsTelemetry && (
				<div className="max-h-48 overflow-y-auto border-t border-line bg-page px-3 py-2" data-subagent-tree-panel="">
					{subagentNodes.length > 0 ? (
						<ul className="space-y-1.5">
							{subagentNodes.map((node, idx) => {
								const id = strOf(node, "agentId", "id", "sessionId") || `sub-${idx}`;
								const state = strOf(node, "state", "status", "runState") || "running";
								const model = strOf(node, "model");
								return (
									<li key={id} className="flex items-center gap-2 rounded-sm border border-line bg-raised px-2.5 py-1" data-subagent-node={id}>
										<span className="min-w-0 flex-1 truncate font-medium text-ink">{strOf(node, "name", "description", "agentType", "role") || id}</span>
										{model && <span className="font-mono text-[11px] text-subtle">{model}</span>}
										<Pill tone={state === "failed" || state === "error" ? "red" : state === "done" || state === "completed" ? "green" : "accent"}>{state}</Pill>
									</li>
								);
							})}
						</ul>
					) : (
						<pre className="overflow-x-auto font-mono text-[11px] text-muted">{JSON.stringify(subagentsTelemetry, null, 2)}</pre>
					)}
				</div>
			)}

			{openTab === "herder" && (
				<div className="max-h-48 space-y-2 overflow-y-auto border-t border-line bg-page px-3 py-2" data-herder-progress-panel="">
					{herderEntries.map(([runId, payload]) => {
						const status = strOf(payload, "status", "state") || "running";
						const completed = numOf(payload, "completedSteps", "completed");
						const total = numOf(payload, "totalSteps", "total");
						const steps = asArray(payload.steps);
						return (
							<div key={runId} className="rounded-sm border border-line bg-raised px-2.5 py-2" data-herder-run-card={runId}>
								<div className="flex items-center gap-2">
									<span className="font-medium text-ink">{strOf(payload, "title", "goal", "phase") || runId}</span>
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
											return (
												<li key={sid} className="flex items-center justify-between text-[11.5px] text-muted">
													<span className="truncate">{strOf(step, "label", "task", "role") || sid}</span>
													<span className="font-mono text-[11px]">{strOf(step, "status") || "pending"}</span>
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

			{openTab === "processes" && (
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
								const status = strOf(proc, "status", "state") || "running";
								return (
									<tr key={id} className="border-b border-line/60 last:border-b-0" data-process-row={id}>
										<td className="py-1 pr-2 font-mono text-ink">{strOf(proc, "name", "command", "label") || id}</td>
										<td className="py-1 pr-2 text-muted">{strOf(proc, "kind") || "job"}</td>
										<td className="py-1 pr-2 tnum text-muted">{numOf(proc, "pid") ?? "—"}</td>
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
