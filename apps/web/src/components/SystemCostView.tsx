import { useQuery } from "@tanstack/react-query";
import {
	createColumnHelper,
	createSortedRowModel,
	metaHelper,
	rowSortingFeature,
	type SortDirection,
	type SortingState,
	sortFn_basic,
	sortFn_text,
	tableFeatures,
	useTable,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { useMemo, useState, useSyncExternalStore } from "react";
import { useApi } from "../lib/api";
import { formatCost, formatCount, formatDateTime } from "../lib/format";
import type {
	TelemetryAnomalyRow,
	TelemetryLatencySummary,
	TelemetryProvenance,
	TelemetryQueryTagRow,
	TelemetryReport,
} from "../lib/types";
import { NodeDiagnosticsModal } from "../nodes/NodeDiagnosticsModal";
import { useOptionalWorkspaceRuntime } from "../nodes/runtime";
import { UI_ICON_STROKE } from "./icons";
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
			<span className="font-mono text-[11px]">
				{provenance.unit} · {provenance.observer}
			</span>
		</span>
	);
}

function SortGlyph({ sorted }: { sorted: false | SortDirection }) {
	if (sorted === "asc") {
		return <ArrowUp size={11} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-ink" aria-hidden="true" />;
	}
	if (sorted === "desc") {
		return <ArrowDown size={11} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-ink" aria-hidden="true" />;
	}
	return (
		<ArrowUpDown
			size={11}
			strokeWidth={UI_ICON_STROKE}
			absoluteStrokeWidth
			className="shrink-0 text-subtle opacity-0 transition-opacity group-hover/th:opacity-60"
			aria-hidden="true"
		/>
	);
}

interface SystemColumnMeta {
	headerClassName?: string;
	cellClassName?: string;
	align?: "left" | "right";
}

// =========================================================================
// 1. DO SQLite QueryTag Breakdown Table
// =========================================================================

interface QueryTagEntry {
	tag: string;
	rowsRead: number;
	rowsWritten: number;
	vmSteps: number;
}

const queryTagFeatures = tableFeatures({
	rowSortingFeature,
	sortedRowModel: createSortedRowModel(),
	tableMeta: metaHelper<{ maxQueryRows: number }>(),
	columnMeta: metaHelper<SystemColumnMeta>(),
});

const queryTagColumnHelper = createColumnHelper<typeof queryTagFeatures, QueryTagEntry>();

const QUERY_TAG_COLUMNS = queryTagColumnHelper.columns([
	queryTagColumnHelper.accessor("tag", {
		header: "QueryTag",
		sortFn: sortFn_text,
		sortDescFirst: false,
		meta: { cellClassName: "font-mono text-ink" },
	}),
	queryTagColumnHelper.accessor("rowsRead", {
		header: "Rows Read",
		sortFn: sortFn_basic,
		sortDescFirst: true,
		meta: { align: "right", cellClassName: "text-right font-mono tnum" },
		cell: ({ getValue }) => formatCount(getValue()),
	}),
	queryTagColumnHelper.accessor("rowsWritten", {
		header: "Rows Written",
		sortFn: sortFn_basic,
		sortDescFirst: true,
		meta: { align: "right", cellClassName: "text-right font-mono tnum text-muted" },
		cell: ({ getValue }) => formatCount(getValue()),
	}),
	queryTagColumnHelper.accessor("vmSteps", {
		header: "VM Steps",
		sortFn: sortFn_basic,
		sortDescFirst: true,
		meta: { align: "right", cellClassName: "text-right font-mono tnum text-muted" },
		cell: ({ getValue }) => formatCount(getValue()),
	}),
	queryTagColumnHelper.display({
		id: "share",
		header: "Share",
		meta: { headerClassName: "w-32" },
		cell: ({ row, table }) => {
			const maxQueryRows = table.options.meta?.maxQueryRows ?? 1;
			return (
				<div className="h-2 w-full overflow-hidden rounded-full bg-soft">
					<div className="h-full bg-accent" style={{ width: `${Math.max(2, (row.original.rowsRead / maxQueryRows) * 100)}%` }} />
				</div>
			);
		},
	}),
]);

function QueryTagsTable({ queryTags }: { queryTags: Record<string, TelemetryQueryTagRow> }) {
	"use no memo";
	const [sorting, setSorting] = useState<SortingState>([{ id: "rowsRead", desc: true }]);

	const data = useMemo<QueryTagEntry[]>(
		() =>
			Object.entries(queryTags).map(([tag, row]) => ({
				tag,
				rowsRead: row.rowsRead,
				rowsWritten: row.rowsWritten,
				vmSteps: row.vmSteps,
			})),
		[queryTags],
	);

	const maxQueryRows = useMemo(() => Math.max(1, ...data.map((row) => row.rowsRead)), [data]);

	const table = useTable({
		features: queryTagFeatures,
		data,
		columns: QUERY_TAG_COLUMNS,
		getRowId: (row) => row.tag,
		enableMultiSort: false,
		enableSortingRemoval: false,
		meta: { maxQueryRows },
		state: { sorting },
		onSortingChange: setSorting,
	});

	return (
		<div className="mt-3 overflow-x-auto">
			<table className="w-full border-collapse text-[12px]">
				<thead>
					{table.getHeaderGroups().map((headerGroup) => (
						<tr key={headerGroup.id} className="border-b border-line-strong text-left text-muted">
							{headerGroup.headers.map((header) => {
								const meta = header.column.columnDef.meta;
								const sorted = header.column.getIsSorted();
								const isRight = meta?.align === "right";
								return (
									<th
										key={header.id}
										scope="col"
										aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
										className={cx("px-2 py-1.5 font-medium", isRight && "text-right", meta?.headerClassName)}
									>
										{header.column.getCanSort() ? (
											<button
												type="button"
												onClick={header.column.getToggleSortingHandler()}
												className={cx(
													"group/th -mx-1 inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-1 whitespace-nowrap hover:text-ink",
													isRight && "flex-row-reverse",
													sorted && "font-semibold text-ink",
												)}
											>
												<table.FlexRender header={header} />
												<SortGlyph sorted={sorted} />
											</button>
										) : (
											<table.FlexRender header={header} />
										)}
									</th>
								);
							})}
						</tr>
					))}
				</thead>
				<tbody>
					{table.getRowModel().rows.map((row) => (
						<tr key={row.id} className="border-b border-line last:border-b-0">
							{row.getAllCells().map((cell) => (
								<td key={cell.id} className={cx("px-2 py-1.5", cell.column.columnDef.meta?.cellClassName)}>
									<table.FlexRender cell={cell} />
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

// =========================================================================
// 2. Stage Latencies Table
// =========================================================================

interface LatencyStageRow {
	stage: string;
	count: number;
	p50Ms: number;
	p95Ms: number;
	p99Ms: number;
}

const latencyFeatures = tableFeatures({
	rowSortingFeature,
	sortedRowModel: createSortedRowModel(),
	columnMeta: metaHelper<SystemColumnMeta>(),
});

const latencyColumnHelper = createColumnHelper<typeof latencyFeatures, LatencyStageRow>();

const LATENCY_COLUMNS = latencyColumnHelper.columns([
	latencyColumnHelper.accessor("stage", {
		header: "Stage",
		sortFn: sortFn_text,
		sortDescFirst: false,
		meta: { cellClassName: "font-mono text-ink" },
	}),
	latencyColumnHelper.accessor("count", {
		header: "Samples",
		sortFn: sortFn_basic,
		sortDescFirst: true,
		meta: { align: "right", cellClassName: "text-right font-mono tnum" },
		cell: ({ getValue }) => formatCount(getValue()),
	}),
	latencyColumnHelper.accessor("p50Ms", {
		header: "p50",
		sortFn: sortFn_basic,
		sortDescFirst: true,
		meta: { align: "right", cellClassName: "text-right font-mono tnum" },
		cell: ({ getValue }) => `${getValue().toFixed(1)} ms`,
	}),
	latencyColumnHelper.accessor("p95Ms", {
		header: "p95",
		sortFn: sortFn_basic,
		sortDescFirst: true,
		meta: { align: "right", cellClassName: "text-right font-mono tnum" },
		cell: ({ getValue }) => `${getValue().toFixed(1)} ms`,
	}),
	latencyColumnHelper.accessor("p99Ms", {
		header: "p99",
		sortFn: sortFn_basic,
		sortDescFirst: true,
		meta: { align: "right", cellClassName: "text-right font-mono tnum" },
		cell: ({ getValue }) => `${getValue().toFixed(1)} ms`,
	}),
]);

function StageLatenciesTable({ latency }: { latency: TelemetryReport["latency"] }) {
	"use no memo";
	const [sorting, setSorting] = useState<SortingState>([]);

	const data = useMemo<LatencyStageRow[]>(() => {
		const entries: Array<[string, TelemetryLatencySummary]> = [
			["trace_owner_ms", latency.traceOwnerMs],
			["trace_public_ms", latency.tracePublicMs],
			["search_total_ms", latency.searchTotalMs],
			["search_collect_ms", latency.searchCollectMs],
			["search_project_ms", latency.searchProjectMs],
			["ingest_stage_r2_ms", latency.ingestStageR2Ms],
			["node_session_rehydrate_ms", latency.nodeSessionRehydrateMs],
		];
		return entries.map(([stage, summary]) => ({
			stage,
			count: summary.count,
			p50Ms: summary.p50Ms,
			p95Ms: summary.p95Ms,
			p99Ms: summary.p99Ms,
		}));
	}, [latency]);

	const table = useTable({
		features: latencyFeatures,
		data,
		columns: LATENCY_COLUMNS,
		getRowId: (row) => row.stage,
		enableMultiSort: false,
		enableSortingRemoval: true,
		state: { sorting },
		onSortingChange: setSorting,
	});

	return (
		<div className="mt-3 overflow-x-auto">
			<table className="w-full border-collapse text-[12px]">
				<thead>
					{table.getHeaderGroups().map((headerGroup) => (
						<tr key={headerGroup.id} className="border-b border-line-strong text-left text-muted">
							{headerGroup.headers.map((header) => {
								const meta = header.column.columnDef.meta;
								const sorted = header.column.getIsSorted();
								const isRight = meta?.align === "right";
								return (
									<th
										key={header.id}
										scope="col"
										aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
										className={cx("px-2 py-1.5 font-medium", isRight && "text-right", meta?.headerClassName)}
									>
										<button
											type="button"
											onClick={header.column.getToggleSortingHandler()}
											className={cx(
												"group/th -mx-1 inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-1 whitespace-nowrap hover:text-ink",
												isRight && "flex-row-reverse",
												sorted && "font-semibold text-ink",
											)}
										>
											<table.FlexRender header={header} />
											<SortGlyph sorted={sorted} />
										</button>
									</th>
								);
							})}
						</tr>
					))}
				</thead>
				<tbody>
					{table.getRowModel().rows.map((row) => (
						<tr key={row.id} className="border-b border-line last:border-b-0">
							{row.getAllCells().map((cell) => (
								<td key={cell.id} className={cx("px-2 py-1.5", cell.column.columnDef.meta?.cellClassName)}>
									<table.FlexRender cell={cell} />
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

// =========================================================================
// 3. Recent Anomalies Table
// =========================================================================

const anomalyFeatures = tableFeatures({
	rowSortingFeature,
	sortedRowModel: createSortedRowModel(),
	columnMeta: metaHelper<SystemColumnMeta>(),
});

const anomalyColumnHelper = createColumnHelper<typeof anomalyFeatures, TelemetryAnomalyRow>();

function formatAnomalyDetails(row: TelemetryAnomalyRow): string {
	return (
		[
			row.detail.status !== undefined ? `status=${row.detail.status}` : null,
			row.detail.wall_ms !== undefined ? `wall=${row.detail.wall_ms}ms` : null,
			row.detail.rows_read !== undefined ? `rows=${row.detail.rows_read}` : null,
			row.detail.code ? `code=${row.detail.code}` : null,
		]
			.filter(Boolean)
			.join(" · ") || "—"
	);
}

const ANOMALY_COLUMNS = anomalyColumnHelper.columns([
	anomalyColumnHelper.accessor("atMs", {
		header: "Time",
		sortFn: sortFn_basic,
		sortDescFirst: true,
		meta: { cellClassName: "whitespace-nowrap text-muted tnum" },
		cell: ({ getValue }) => formatDateTime(new Date(getValue()).toISOString()),
	}),
	anomalyColumnHelper.accessor("kind", {
		header: "Kind",
		sortFn: sortFn_text,
		sortDescFirst: false,
		cell: ({ getValue }) => {
			const kind = getValue();
			return <Pill tone={kind.includes("5xx") || kind.includes("503") || kind.includes("error") ? "red" : "yellow"}>{kind}</Pill>;
		},
	}),
	anomalyColumnHelper.accessor("entry", {
		header: "Entry",
		sortFn: sortFn_text,
		sortDescFirst: false,
		meta: { cellClassName: "font-mono text-ink" },
	}),
	anomalyColumnHelper.display({
		id: "details",
		header: "Details",
		meta: { cellClassName: "font-mono text-[11px] text-muted" },
		cell: ({ row }) => formatAnomalyDetails(row.original),
	}),
	anomalyColumnHelper.accessor((row) => row.detail.req_id ?? undefined, {
		id: "reqId",
		header: "Request ID",
		sortFn: sortFn_text,
		sortDescFirst: false,
		sortUndefined: "last",
		meta: { cellClassName: "font-mono text-[11px] text-muted" },
		cell: ({ getValue }) => getValue() ?? "—",
	}),
]);

function RecentAnomaliesTable({ anomalies }: { anomalies: TelemetryAnomalyRow[] }) {
	"use no memo";
	const [sorting, setSorting] = useState<SortingState>([]);

	const table = useTable({
		features: anomalyFeatures,
		data: anomalies,
		columns: ANOMALY_COLUMNS,
		getRowId: (row) => String(row.seq),
		enableMultiSort: false,
		enableSortingRemoval: true,
		state: { sorting },
		onSortingChange: setSorting,
	});

	return (
		<div className="mt-3 overflow-x-auto">
			<table className="w-full border-collapse text-[12px]">
				<thead>
					{table.getHeaderGroups().map((headerGroup) => (
						<tr key={headerGroup.id} className="border-b border-line-strong text-left text-muted">
							{headerGroup.headers.map((header) => {
								const meta = header.column.columnDef.meta;
								const sorted = header.column.getIsSorted();
								return (
									<th
										key={header.id}
										scope="col"
										aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
										className={cx("px-2 py-1.5 font-medium", meta?.headerClassName)}
									>
										{header.column.getCanSort() ? (
											<button
												type="button"
												onClick={header.column.getToggleSortingHandler()}
												className={cx(
													"group/th -mx-1 inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-1 whitespace-nowrap hover:text-ink",
													sorted && "font-semibold text-ink",
												)}
											>
												<table.FlexRender header={header} />
												<SortGlyph sorted={sorted} />
											</button>
										) : (
											<table.FlexRender header={header} />
										)}
									</th>
								);
							})}
						</tr>
					))}
				</thead>
				<tbody>
					{table.getRowModel().rows.map((row) => (
						<tr key={row.id} className="border-b border-line last:border-b-0">
							{row.getAllCells().map((cell) => (
								<td key={cell.id} className={cx("px-2 py-1.5", cell.column.columnDef.meta?.cellClassName)}>
									<table.FlexRender cell={cell} />
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

// =========================================================================
// Main SystemCostView
// =========================================================================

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
			<div className="mt-6 space-y-4" role="status" aria-busy="true" aria-label="Loading system telemetry">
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
	const capWarn = cap.warn || cap.dbSizeBytes >= 7_000_000_000 || (cap.projectedDaysTo10Gb !== null && cap.projectedDaysTo10Gb < 90);
	const capPct = Math.min(100, Math.max(0, cap.pctOf10Gb));
	const totalTableRows = Object.values(cap.tableRows).reduce((sum, count) => sum + count, 0);

	const queryTagValues = Object.values(data.compute.queryTags);
	const topQueryTag = queryTagValues.reduce<TelemetryQueryTagRow | undefined>(
		(best, row) => (!best || row.rowsRead > best.rowsRead ? row : best),
		undefined,
	);
	const committed = data.storage.committedR2;
	const reconciled = data.storage.reconciledR2;
	const ratios = data.storage.ratios;
	const net = data.network;
	const totalWsIn = net.wsFramesIn.node + net.wsFramesIn.client + net.wsFramesIn.relay;
	const totalWsOut = net.wsFramesOut.node + net.wsFramesOut.client + net.wsFramesOut.relay;
	const wakes = data.compute.doWakesTotal;
	const totalWakes = wakes.wsClient + wakes.wsNode + wakes.wsRelay + wakes.httpIngest + wakes.httpQuery + wakes.alarmGc + wakes.alarmWs;
	const cost = data.costEstimate;

	return (
		<div className="mt-6 space-y-6" data-system-cost-view="">
			<div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted">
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
					<button
						type="button"
						className={cx(BUTTON.quiet, "h-7 px-2 text-[12px]")}
						disabled={telemetry.isFetching}
						onClick={() => void telemetry.refetch()}
					>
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
							{reconciled.reconciledAtMs
								? ` (as_of ${formatDateTime(new Date(reconciled.reconciledAtMs).toISOString())})`
								: " (reconciliation pending)"}
						</p>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<ProvenanceBadge provenance={committed.provenance} />
						<ProvenanceBadge provenance={reconciled.provenance} />
					</div>
				</div>
				<div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
					<MetricTile
						label="Committed Logical"
						value={formatBytes(committed.totalBytes)}
						sub={`raw JSONL: ${formatBytes(committed.rawJsonlBytes)}`}
					/>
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
					{topQueryTag && <ProvenanceBadge provenance={topQueryTag.provenance} />}
				</div>
				{queryTagValues.length === 0 ? (
					<p className="mt-2 text-[12px] text-muted">No QueryTag samples recorded in this window.</p>
				) : (
					<QueryTagsTable queryTags={data.compute.queryTags} />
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
				<StageLatenciesTable latency={data.latency} />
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
						<div className="text-[12px] text-muted">Gross Estimated USD</div>
						<div className="mt-1 font-mono text-[20px] font-semibold text-ink">{formatCost(cost.grossUsd)}</div>
						<div className="mt-0.5 text-[11px] text-muted">Before free-tier allowances</div>
					</div>
					{cost.netUsdEnabled === true && cost.netUsd !== null && (
						<div className="rounded-sm border border-accent/50 bg-accent-soft/20 p-3" data-net-usd-card="">
							<div className="text-[12px] text-muted">Net Billable USD</div>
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
					<div className="mt-2.5 text-[12px] text-subtle">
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
					<p className="mt-2 text-[12px] text-muted">No anomalies recorded in this window.</p>
				) : (
					<RecentAnomaliesTable anomalies={data.anomalies} />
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
