import { useCallback, useEffect, useId, useState } from "react";
import { SandboxDiagnosticRow } from "../components/settings/NodeSandboxSettingsPanel";
import { Badge, Button, Callout, Checkbox, Dialog, DialogContent, DialogTitle } from "../components/ui";
import { NodeRequestError } from "./channel";
import type { NodesClient } from "./client";
import type { ClientRole, NodeDiagnosticsResult, NodeDiskUsage } from "./contract";

function formatBytes(bytes: number | undefined): string {
	if (bytes === undefined || !Number.isFinite(bytes)) return "—";
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
	if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${Math.round(bytes)} B`;
}

function formatUptime(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	const d = Math.floor(seconds / 86400);
	const h = Math.floor((seconds % 86400) / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	if (d > 0) return `${d}d ${h}h`;
	if (h > 0) return `${h}h ${m}m`;
	return `${m}m ${Math.floor(seconds % 60)}s`;
}

export interface NodeDiagnosticsModalProps {
	nodeId: string;
	nodeName: string;
	client: NodesClient;
	clientRole?: ClientRole;
	onClose: () => void;
}

/**
 * RFC-006 Phase 3 Node Diagnostics modal (`node.diagnostics`):
 * displays OS/arch, `$PIKA_NODE_HOME` + checkout disk usage with `< 10%` free warning badge,
 * `agent-host` worker RSS/heap table, active processes, RTT, ICE candidate type,
 * `admin`-only redacted log tails (`<= 64 KiB`), and E2E `Request.id`.
 */
export function NodeDiagnosticsModal({ nodeId, nodeName, client, clientRole, onClose }: NodeDiagnosticsModalProps) {
	const titleId = useId();
	const isAdmin = clientRole === "admin";
	const [includeLogs, setIncludeLogs] = useState(false);
	const [loading, setLoading] = useState(true);
	const [diagnostics, setDiagnostics] = useState<NodeDiagnosticsResult | null>(null);
	const [requestId, setRequestId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(
		async (wantLogs: boolean) => {
			setLoading(true);
			setError(null);
			try {
				const res = await client.nodeDiagnostics(nodeId, isAdmin && wantLogs);
				setDiagnostics(res.diagnostics);
				setRequestId(res.requestId);
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
				if (cause instanceof NodeRequestError && cause.requestId) {
					setRequestId(cause.requestId);
				}
			} finally {
				setLoading(false);
			}
		},
		[client, isAdmin, nodeId],
	);

	useEffect(() => {
		void load(includeLogs);
	}, [load, includeLogs]);

	const disks = diagnostics?.disks ?? [];
	const anyLowSpace = disks.some((item) => item.lowSpace || item.freePercent < 10);
	const coalescingRatio =
		diagnostics?.rawSdkDeltas && diagnostics.coalescedWsFrames && diagnostics.coalescedWsFrames > 0
			? diagnostics.rawSdkDeltas / diagnostics.coalescedWsFrames
			: undefined;

	return (
		<Dialog
			open
			modal
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent aria-labelledby={titleId} data-dialog="Node Diagnostics">
				<DialogTitle id={titleId}>{`Node Diagnostics · ${nodeName}`}</DialogTitle>
				<div className="mt-3 space-y-4 text-ui" data-node-diagnostics-modal={nodeId}>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-2">
							{requestId && (
								<span className="rounded-sm bg-soft px-2 py-0.5 font-mono text-meta text-muted" data-diagnostics-request-id={requestId}>
									Request ID: {requestId}
								</span>
							)}
							{anyLowSpace && (
								<Badge variant="red">
									<span data-low-space-warning="">Low disk space (&lt; 10% free)</span>
								</Badge>
							)}
						</div>
						<div className="flex items-center gap-2">
							{isAdmin ? (
								<label className="inline-flex cursor-pointer items-center gap-1.5 text-ui text-muted">
									<Checkbox
										checked={includeLogs}
										onCheckedChange={(checked) => setIncludeLogs(checked === true)}
										data-diagnostics-include-logs=""
									/>
									Include redacted logs (&le; 64 KiB)
								</label>
							) : (
								<span className="text-meta text-subtle" data-diagnostics-logs-locked="">
									Log tails require admin role
								</span>
							)}
							<Button
								type="button"
								variant="secondary"
								size="sm"
								className="px-2"
								disabled={loading}
								onClick={() => void load(includeLogs)}
							>
								{loading ? "Loading…" : "Refresh"}
							</Button>
						</div>
					</div>

					{error && <Callout tone="red">{error}</Callout>}

					{diagnostics && (
						<>
							<div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
								<StatCell label="Platform" value={`${diagnostics.os} / ${diagnostics.arch}`} />
								<StatCell label="pika-node" value={diagnostics.daemonVersion} />
								<StatCell label="Node.js" value={diagnostics.nodeVersion} />
								<StatCell label="Uptime" value={formatUptime(diagnostics.uptimeMs)} />
								<StatCell label="Daemon RSS" value={formatBytes(diagnostics.daemonRssBytes)} />
								<StatCell label="Active Processes" value={String(diagnostics.activeProcessesCount)} />
								<StatCell label="RTT" value={diagnostics.rttMs !== undefined ? `${diagnostics.rttMs} ms` : "—"} />
								<StatCell label="ICE Type" value={diagnostics.iceCandidateType ?? "Plane 1"} />
								<StatCell
									label="P2P / TURN"
									value={
										diagnostics.rtcP2pBytes !== undefined || diagnostics.rtcTurnBytes !== undefined
											? `${formatBytes(diagnostics.rtcP2pBytes)} / ${formatBytes(diagnostics.rtcTurnBytes)}`
											: "—"
									}
								/>
							</div>

							{coalescingRatio !== undefined && (
								<div className="text-meta text-muted">
									SDK delta coalescing ratio: <span className="font-mono text-ink">{coalescingRatio.toFixed(2)}×</span> (
									{diagnostics.rawSdkDeltas} raw &rarr; {diagnostics.coalescedWsFrames} WS frames)
								</div>
							)}

							{diagnostics.sandbox && (
								<section>
									<h3 className="mb-1.5 text-meta font-medium text-muted">Command sandbox</h3>
									<SandboxDiagnosticRow diagnostic={diagnostics.sandbox} />
								</section>
							)}

							<section>
								<h3 className="mb-1.5 text-meta font-medium text-muted">Disk usage</h3>
								{disks.length === 0 ? (
									<p className="text-talk text-muted">No disk mounts reported.</p>
								) : (
									<div className="overflow-x-auto rounded-sm border border-line">
										<table className="w-full border-collapse text-meta" data-diagnostics-disk="">
											<thead>
												<tr className="border-b border-line bg-soft text-left text-muted">
													<th className="px-2 py-1">Path</th>
													<th className="px-2 py-1">Free</th>
													<th className="px-2 py-1">Total</th>
													<th className="px-2 py-1">Status</th>
												</tr>
											</thead>
											<tbody>
												{disks.map((entry) => (
													<DiskRow key={entry.path} usage={entry} />
												))}
											</tbody>
										</table>
									</div>
								)}
							</section>

							<section>
								<h3 className="mb-1.5 text-meta font-medium text-muted">agent-host workers ({diagnostics.workers.length})</h3>
								{diagnostics.workers.length === 0 ? (
									<p className="text-talk text-muted">No active agent-host workers.</p>
								) : (
									<div className="overflow-x-auto rounded-sm border border-line">
										<table className="w-full border-collapse text-meta" data-diagnostics-workers="">
											<thead>
												<tr className="border-b border-line bg-soft text-left text-muted">
													<th className="px-2 py-1">Agent / Session</th>
													<th className="px-2 py-1">PID</th>
													<th className="px-2 py-1">RSS</th>
													<th className="px-2 py-1">Heap</th>
													<th className="px-2 py-1">State</th>
												</tr>
											</thead>
											<tbody>
												{diagnostics.workers.map((worker) => (
													<tr
														key={`${worker.agentId ?? worker.rootSessionId}-${worker.pid}`}
														className="border-b border-line last:border-b-0"
													>
														<td className="px-2 py-1 font-mono text-ink">{worker.agentId ?? worker.rootSessionId}</td>
														<td className="px-2 py-1 font-mono text-muted">{worker.pid}</td>
														<td className="px-2 py-1 font-mono">{formatBytes(worker.rssBytes)}</td>
														<td className="px-2 py-1 font-mono text-muted">{formatBytes(worker.heapUsedBytes)}</td>
														<td className="px-2 py-1">{worker.runState}</td>
													</tr>
												))}
											</tbody>
										</table>
									</div>
								)}
							</section>

							{isAdmin && diagnostics.logs && (
								<section className="space-y-2" data-diagnostics-logs="">
									<div className="flex items-center gap-2">
										<h3 className="text-meta font-medium text-muted">Redacted log tails</h3>
										{diagnostics.logs.truncated && <Badge variant="yellow">Truncated to &le; 64 KiB</Badge>}
									</div>
									{diagnostics.logs.daemonLog && (
										<div>
											<div className="mb-1 text-meta font-medium text-muted">daemon.log</div>
											<pre className="max-h-40 overflow-auto rounded-sm border border-line bg-code p-2 font-mono text-meta whitespace-pre-wrap">
												{diagnostics.logs.daemonLog}
											</pre>
										</div>
									)}
									{diagnostics.logs.workerStderr &&
										Object.entries(diagnostics.logs.workerStderr).map(([workerId, stderr]) => (
											<div key={workerId}>
												<div className="mb-1 text-meta font-medium text-muted">worker stderr · {workerId}</div>
												<pre className="max-h-40 overflow-auto rounded-sm border border-line bg-code p-2 font-mono text-meta whitespace-pre-wrap">
													{stderr}
												</pre>
											</div>
										))}
								</section>
							)}
						</>
					)}

					<div className="flex justify-end pt-1">
						<Button type="button" variant="secondary" onClick={onClose}>
							Close
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}

function StatCell({ label, value }: { label: string; value: string }) {
	return (
		<div className="rounded-sm border border-line bg-raised px-2.5 py-1.5">
			<div className="text-meta text-muted">{label}</div>
			<div className="truncate font-mono text-meta font-medium text-ink">{value}</div>
		</div>
	);
}

function DiskRow({ usage }: { usage: NodeDiskUsage }) {
	const low = usage.lowSpace || usage.freePercent < 10;
	return (
		<tr className="border-b border-line last:border-b-0">
			<td className="px-2 py-1 font-mono text-ink">{usage.path}</td>
			<td className="px-2 py-1 font-mono">
				{formatBytes(usage.freeBytes)} ({usage.freePercent.toFixed(1)}%)
			</td>
			<td className="px-2 py-1 font-mono text-muted">{formatBytes(usage.totalBytes)}</td>
			<td className="px-2 py-1">{low ? <Badge variant="red">&lt; 10% free</Badge> : <Badge variant="green">OK</Badge>}</td>
		</tr>
	);
}
