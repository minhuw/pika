import { useQuery } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { useApi } from "../lib/api";
import { formatCost, formatCount, formatDateTime } from "../lib/format";
import type { TelemetryLatencySummary, TelemetryProvenance, TelemetryReport } from "../lib/types";
import { NodeDiagnosticsModal } from "../nodes/NodeDiagnosticsModal";
import { useOptionalWorkspaceRuntime } from "../nodes/runtime";
import { BUTTON, cx, ErrorState, Pill, Skeleton } from "./ui";

const EMPTY_SNAP = { status: "loading" as const, nodes: [] };
const noop = () => () => {};

function formatBytes(bytes: number | null | undefined): string {
	if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
	if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
	if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
	if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} KB`;
	return `${Math.round(bytes)} B`;
}

function formatRatio(value: number | null | undefined, suffix = "×"): string {
	if (value === null || value === undefined || !Number.isFinite(value)) return "—";
	return `${value.toFixed(2)}${suffix}`;
}

function formatPct(value: number | null | undefined): string {
	if (value === null || value === undefined || !Number.isFinite(value)) return "—";
	return `${(value * 100).toFixed(1)}%`;
}

function ProvenanceBadge({ provenance }: { provenance: TelemetryProvenance }) {
	const tone = provenance.quality === "exact" ? "green" : provenance.quality === "estimated" ? "yellow" : "neutral";
	return (
		<span
			className="inline-flex items-center gap-1 text-[11px] text-muted"
			data-provenance={`${provenance.unit}|${provenance.observer}|${provenance.quality}`}
			title={`Unit: ${provenance.unit}, Observer: ${provenance.observer}, Quality: ${provenance.quality}`}
		>
			<Pill tone={tone}>{provenance.quality}</Pill>
			<span className="font-mono text-[10.5px]">
				{provenance.unit} · {provenance.observer}
			</span>
		</span>
	);
}

export interface SystemCostViewProps {
	days: 7 | 30 | 90;
}

export function SystemCostView({ days }: SystemCostViewProps) {
	const api = useApi();
	const runtime = useOptionalWorkspaceRuntime();
	const client = runtime?.client ?? null;
	const snapshot = useSyncExternalStore(client?.subscribe ?? noop, client?.getSnapshot ?? (() => EMPTY_SNAP));
	const [diagNode, setDiagNode] = useState<{ id: string; name: string } | null>(null);

	const telemetry = useQuery({
		queryKey: ["telemetry", days],
		queryFn: () => api.telemetry(days),
		refetchInterval: 60_000,
	});

	if (telemetry.isPending) {
		return (
			<div className="mt-6 space-y-4" aria-busy="true" aria-label="Loading system telemetry">
				<Skeleton className="h-28 w-full" />
				<Skeleton className="h-44 w-full" />
			</div>
		);
	}

	if (telemetry.isError || !telemetry.data) {
		return (
			<div className="mt-6">
				<ErrorState error={telemetry.error ?? new Error("Telemetry unavailable")} onRetry={() => void telemetry.refetch()} />
			</div>
		);
	}

	const data: TelemetryReport = telemetry.data;
	const readyNodes = snapshot.nodes.filter((item) => item.link.kind === "ready");
	const cap = data.storage.doSqlite;
	const capWarn =
		cap.warn ||
		cap.dbSizeBytes >= 7_000_000_000 ||
		(cap.projectedDaysTo10Gb !== null && cap.projectedDaysTo10Gb < 90);
	const capPct = Math.min(100, Math.max(0, cap.pctOf10Gb));
	const totalTableRows = Object.values(cap.tableRows).reduce((sum, count) => sum + count, 0);

	const queryTagEntries = Object.entries(data.compute.queryTags).sort((a, b) => b[1].rowsRead - a[1].rowsRead);
	const maxQueryRows = Math.max(1, ...queryTagEntries.map(([, row]) => row.rowsRead));
	const committed = data.storage.committedR2;
	const reconciled = data.storage.reconciledR2;
	const ratios = data.storage.ratios;
	const net = data.network;
	const totalWsIn = net.wsFramesIn.node + net.wsFramesIn.client + net.wsFramesIn.relay;
	const totalWsOut = net.wsFramesOut.node + net.wsFramesOut.client + net.wsFramesOut.relay;
	const wakes = data.compute.doWakesTotal;
	const totalWakes = wakes.wsClient + wakes.wsNode + wakes.wsRelay + wakes.httpIngest + wakes.httpQuery + wakes.alarmGc + wakes.alarmWs;
	const cost = data.costEstimate;

	const latencyRows: Array<{ stage: string; summary: TelemetryLatencySummary }> = [
		{ stage: "trace_owner_ms", summary: data.latency.traceOwnerMs },
		{ stage: "trace_public_ms", summary: data.latency.tracePublicMs },
		{ stage: "search_total_ms", summary: data.latency.searchTotalMs },
		{ stage: "search_collect_ms", summary: data.latency.searchCollectMs },
		{ stage: "search_project_ms", summary: data.latency.searchProjectMs },
		{ stage: "ingest_stage_r2_ms", summary: data.latency.ingestStageR2Ms },
		{ stage: "node_session_rehydrate_ms", summary: data.latency.nodeSessionRehydrateMs },
	];

	return (
		<div className="mt-6 space-y-6" data-system-cost-view="">
			<div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-muted">
				<span>
					Window: <strong className="text-ink">{data.days} days</strong> · Generated{" "}
					<span className="font-mono">{formatDateTime(new Date(data.generatedAtMs).toISOString())}</span>
				</span>
				<div className="flex flex-wrap items-center gap-2">
					{readyNodes.map((node) => (
						<button
							key={node.info.id}
							type="button"
							className={cx(BUTTON.secondary, "h-7 px-2.5 text-[12px]")}
							onClick={() => setDiagNode({ id: node.info.id, name: node.info.name })}
							data-open-node-diagnostics={node.info.id}
						>
							Node Diagnostics · {node.info.name}
						</button>
					))}
					<button type="button" className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")} disabled={telemetry.isFetching} onClick={() => void telemetry.refetch()}>
						{telemetry.isFetching ? "Refreshing…" : "Refresh"}
					</button>
				</div>
			</div>

			{/* 10 GB DO SQLite Capacity & Runway */}
			<section className="rounded-md border border-line bg-raised p-4" data-do-capacity-card="">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-2">
						<h2 className="text-[15px] font-semibold">10 GB DO SQLite Capacity &amp; Runway</h2>
						{capWarn && (
							<Pill tone="red">
								<span data-capacity-warn-badge="">Capacity Warning (&ge; 7.0 GB or &lt; 90d)</span>
							</Pill>
						)}
					</div>
					<ProvenanceBadge provenance={cap.provenance} />
				</div>
				<div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
					<MetricTile label="DB Size" value={formatBytes(cap.dbSizeBytes)} sub={`${cap.pctOf10Gb.toFixed(1)}% of 10 GB`} />
					<MetricTile label="7d Slope" value={`${formatBytes(cap.slopeBytesPerDay7d)}/day`} />
					<MetricTile
						label="Projected Runway"
						value={cap.projectedDaysTo10Gb !== null ? `${Math.round(cap.projectedDaysTo10Gb)} days` : "Stable"}
						sub="to 10 GB limit"
					/>
					<MetricTile label="Table Rows" value={formatCount(totalTableRows)} sub={`${Object.keys(cap.tableRows).length} tables`} />
				</div>
				<div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-soft">
					<div className={cx("h-full transition-all", capWarn ? "bg-red" : "bg-accent")} style={{ width: `${capPct}%` }} />
				</div>
			</section>

			{/* R2 Storage Accounting & 4 Efficiency Ratios */}
			<section className="rounded-md border border-line bg-raised p-4" data-r2-efficiency-card="">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h2 className="text-[15px] font-semibold">R2 Storage &amp; Efficiency Ratios</h2>
						<p className="text-[12px] text-muted">
							Committed logical bytes vs reconciled physical bucket bytes
							{reconciled.reconciledAtMs ? ` (as_of ${formatDateTime(new Date(reconciled.reconciledAtMs).toISOString())})` : " (reconciliation pending)"}
						</p>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<ProvenanceBadge provenance={committed.provenance} />
						<ProvenanceBadge provenance={reconciled.provenance} />
					</div>
				</div>
				<div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
					<MetricTile label="Committed Logical" value={formatBytes(committed.totalBytes)} sub={`raw JSONL: ${formatBytes(committed.rawJsonlBytes)}`} />
					<MetricTile
						label="Reconciled Physical"
						value={formatBytes(reconciled.physicalR2Bytes)}
						sub={reconciled.reconciledAtMs ? "as_of reconciled" : "not reconciled"}
					/>
					<MetricTile label="R2 Class A / B Ops" value={`${formatCount(net.r2ClassAOps)} / ${formatCount(net.r2ClassBOps)}`} />
					<MetricTile label="Footer Cache Hit" value={formatPct(net.isolateFooterCacheHitRatio)} />
				</div>
				<div className="mt-3 grid grid-cols-2 gap-3 border-t border-line pt-3 sm:grid-cols-4" data-r2-ratios="">
					<MetricTile label="Transcript Compression" value={formatRatio(ratios.transcriptCompression)} sub="raw / zstd" />
					<MetricTile label="Search Index Multiplier" value={formatRatio(ratios.searchIndexMultiplier)} sub="index / transcript" />
					<MetricTile label="Compaction Write Amp" value={formatRatio(ratios.compactionWriteAmplification)} sub="rewritten / ingested" />
					<MetricTile label="Staging / Retired Share" value={formatPct(ratios.stagingRetiredShare)} sub="non-live bytes" />
				</div>
			</section>

			{/* QueryTag Breakdown */}
			<section className="rounded-md border border-line bg-raised p-4" data-query-tags-section="">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h2 className="text-[15px] font-semibold">DO SQLite QueryTag Breakdown</h2>
					{queryTagEntries[0] && <ProvenanceBadge provenance={queryTagEntries[0][1].provenance} />}
				</div>
				{queryTagEntries.length === 0 ? (
					<p className="mt-2 text-[12.5px] text-muted">No QueryTag samples recorded in this window.</p>
				) : (
					<div className="mt-3 overflow-x-auto">
						<table className="w-full border-collapse text-[12.5px]">
							<thead>
								<tr className="border-b border-line-strong text-left text-muted">
									<th className="px-2 py-1.5">QueryTag</th>
									<th className="px-2 py-1.5 text-right">Rows Read</th>
									<th className="px-2 py-1.5 text-right">Rows Written</th>
									<th className="px-2 py-1.5 text-right">VM Steps</th>
									<th className="px-2 py-1.5 w-32">Share</th>
								</tr>
							</thead>
							<tbody>
								{queryTagEntries.map(([tag, row]) => (
									<tr key={tag} className="border-b border-line last:border-b-0">
										<td className="px-2 py-1.5 font-mono text-ink">{tag}</td>
										<td className="px-2 py-1.5 text-right font-mono">{formatCount(row.rowsRead)}</td>
										<td className="px-2 py-1.5 text-right font-mono text-muted">{formatCount(row.rowsWritten)}</td>
										<td className="px-2 py-1.5 text-right font-mono text-muted">{formatCount(row.vmSteps)}</td>
										<td className="px-2 py-1.5">
											<div className="h-2 w-full overflow-hidden rounded-full bg-soft">
												<div className="h-full bg-accent" style={{ width: `${Math.max(2, (row.rowsRead / maxQueryRows) * 100)}%` }} />
											</div>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</section>

			{/* WebSocket / Coalescing & Compute / Memory */}
			<div className="grid gap-4 lg:grid-cols-2">
				<section className="rounded-md border border-line bg-raised p-4" data-ws-telemetry-card="">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h2 className="text-[15px] font-semibold">WebSocket &amp; Coalescing</h2>
						<ProvenanceBadge provenance={{ unit: "frames", observer: "do_ws_hub", quality: "exact" }} />
					</div>
					<div className="mt-3 grid grid-cols-2 gap-3">
						<MetricTile label="Inbound / Outbound" value={`${formatCount(totalWsIn)} / ${formatCount(totalWsOut)}`} />
						<MetricTile label="Billed DO Requests" value={formatCount(net.wsFramesIn.billedDoRequests20To1)} sub="20:1 WS ratio" />
						<MetricTile label="Drops (1008 / 4429)" value={`${net.wsDrops.code1008} / ${net.wsDrops.code4429}`} />
						<MetricTile label="WebRTC P2P / TURN" value={`${formatBytes(net.rtcP2pBytes)} / ${formatBytes(net.rtcTurnBytes)}`} />
					</div>
				</section>

				<section className="rounded-md border border-line bg-raised p-4" data-compute-memory-card="">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h2 className="text-[15px] font-semibold">Compute &amp; Memory</h2>
						<ProvenanceBadge provenance={wakes.provenance} />
					</div>
					<div className="mt-3 grid grid-cols-2 gap-3">
						<MetricTile label="DO Wakes" value={formatCount(totalWakes)} />
						<MetricTile label="Active DO GB-s" value={data.compute.doActiveGbS.toFixed(2)} />
						<MetricTile
							label="Worker / Queue CPU"
							value={`${formatCount(data.compute.workerCpuMs.value)} / ${formatCount(data.compute.queueCpuMs.value)} ms`}
							sub={data.compute.workerCpuMs.provenance.quality}
						/>
						<MetricTile
							label="CapAlloc Heap / Wasm"
							value={`${formatCount(data.compute.heapPeakKb.value)} KB / ${data.compute.wasmMb.value.toFixed(1)} MB`}
							sub={data.compute.heapPeakKb.provenance.quality}
						/>
					</div>
				</section>
			</div>

			{/* Stage Latency Summary */}
			<section className="rounded-md border border-line bg-raised p-4" data-latency-section="">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h2 className="text-[15px] font-semibold">Stage Latencies</h2>
					<ProvenanceBadge provenance={{ unit: "ms", observer: "worker_do", quality: "exact" }} />
				</div>
				<div className="mt-3 overflow-x-auto">
					<table className="w-full border-collapse text-[12.5px]">
						<thead>
							<tr className="border-b border-line-strong text-left text-muted">
								<th className="px-2 py-1.5">Stage</th>
								<th className="px-2 py-1.5 text-right">Samples</th>
								<th className="px-2 py-1.5 text-right">p50</th>
								<th className="px-2 py-1.5 text-right">p95</th>
								<th className="px-2 py-1.5 text-right">p99</th>
							</tr>
						</thead>
						<tbody>
							{latencyRows.map(({ stage, summary }) => (
								<tr key={stage} className="border-b border-line last:border-b-0">
									<td className="px-2 py-1.5 font-mono text-ink">{stage}</td>
									<td className="px-2 py-1.5 text-right font-mono">{formatCount(summary.count)}</td>
									<td className="px-2 py-1.5 text-right font-mono">{summary.p50Ms.toFixed(1)} ms</td>
									<td className="px-2 py-1.5 text-right font-mono">{summary.p95Ms.toFixed(1)} ms</td>
									<td className="px-2 py-1.5 text-right font-mono">{summary.p99Ms.toFixed(1)} ms</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>

			{/* Gross (and gated Net) Cloudflare USD Cost Estimator */}
			<section className="rounded-md border border-line bg-raised p-4" data-cost-estimate-card="">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h2 className="text-[15px] font-semibold">Cloudflare USD Cost Estimator</h2>
						<p className="text-[12px] text-muted">
							Gross list-rate estimate · Rates effective <code className="code-chip">{cost.ratesEffectiveDate}</code>
						</p>
					</div>
					<ProvenanceBadge provenance={cost.provenance} />
				</div>
				<div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
					<div className="rounded-sm border border-line bg-page p-3" data-gross-usd-card="">
						<div className="text-[11.5px] text-muted">Gross Estimated USD</div>
						<div className="mt-1 font-mono text-[20px] font-semibold text-ink">{formatCost(cost.grossUsd)}</div>
						<div className="mt-0.5 text-[11px] text-muted">Before free-tier allowances</div>
					</div>
					{cost.netUsdEnabled === true && cost.netUsd !== null && (
						<div className="rounded-sm border border-accent/50 bg-accent-soft/20 p-3" data-net-usd-card="">
							<div className="text-[11.5px] text-muted">Net Billable USD</div>
							<div className="mt-1 font-mono text-[20px] font-semibold text-ink">{formatCost(cost.netUsd)}</div>
							<div className="mt-0.5 text-[11px] text-muted">Reconciled billing cycle</div>
						</div>
					)}
				</div>
				<div className="mt-3 flex flex-wrap gap-2 text-[12px]">
					{Object.entries(cost.breakdownGrossUsd).map(([key, usd]) => (
						<span key={key} className="rounded-sm border border-line bg-page px-2 py-1 font-mono text-muted">
							{key}: <span className="text-ink">{formatCost(usd)}</span>
						</span>
					))}
				</div>
				{!cost.netUsdEnabled && (
					<div className="mt-2.5 text-[11.5px] text-subtle">
						Net billable USD cards remain gated off until one full billing cycle is reconciled against Cloudflare invoices.
					</div>
				)}
			</section>

			{/* Recent Anomalies Table */}
			<section className="rounded-md border border-line bg-raised p-4" data-anomalies-table="">
				<div className="flex items-center justify-between gap-2">
					<h2 className="text-[15px] font-semibold">Recent Anomalies ({data.anomalies.length})</h2>
				</div>
				{data.anomalies.length === 0 ? (
					<p className="mt-2 text-[12.5px] text-muted">No anomalies recorded in this window.</p>
				) : (
					<div className="mt-3 overflow-x-auto">
						<table className="w-full border-collapse text-[12.5px]">
							<thead>
								<tr className="border-b border-line-strong text-left text-muted">
									<th className="px-2 py-1.5">Time</th>
									<th className="px-2 py-1.5">Kind</th>
									<th className="px-2 py-1.5">Entry</th>
									<th className="px-2 py-1.5">Details</th>
									<th className="px-2 py-1.5">Request ID</th>
								</tr>
							</thead>
							<tbody>
								{data.anomalies.map((row) => (
									<tr key={row.seq} className="border-b border-line last:border-b-0">
										<td className="px-2 py-1.5 whitespace-nowrap text-muted">{formatDateTime(new Date(row.atMs).toISOString())}</td>
										<td className="px-2 py-1.5">
											<Pill tone={row.kind.includes("5xx") || row.kind.includes("503") || row.kind.includes("error") ? "red" : "yellow"}>
												{row.kind}
											</Pill>
										</td>
										<td className="px-2 py-1.5 font-mono text-ink">{row.entry}</td>
										<td className="px-2 py-1.5 font-mono text-[11.5px] text-muted">
											{[
												row.detail.status !== undefined ? `status=${row.detail.status}` : null,
												row.detail.wall_ms !== undefined ? `wall=${row.detail.wall_ms}ms` : null,
												row.detail.rows_read !== undefined ? `rows=${row.detail.rows_read}` : null,
												row.detail.code ? `code=${row.detail.code}` : null,
											]
												.filter(Boolean)
												.join(" · ") || "—"}
										</td>
										<td className="px-2 py-1.5 font-mono text-[11px] text-muted">{row.detail.req_id ?? "—"}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
			</section>

			{diagNode && client && (
				<NodeDiagnosticsModal
					nodeId={diagNode.id}
					nodeName={diagNode.name}
					client={client}
					clientRole={client.clientRole(diagNode.id)}
					onClose={() => setDiagNode(null)}
				/>
			)}
		</div>
	);
}

function MetricTile({ label, value, sub }: { label: string; value: string; sub?: string }) {
	return (
		<div className="rounded-sm border border-line bg-page px-3 py-2">
			<div className="text-[11px] text-muted">{label}</div>
			<div className="mt-0.5 font-mono text-[15px] font-semibold text-ink">{value}</div>
			{sub && <div className="text-[11px] text-subtle">{sub}</div>}
		</div>
	);
}
