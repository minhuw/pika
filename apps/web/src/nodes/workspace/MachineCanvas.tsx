/**
 * Dedicated per-machine live overview canvas (`MachineCanvas`).
 *
 * Displays live host + daemon resource telemetry (`node.diagnostics`, polled every 5 s while visible),
 * running & active agents paired with their `agent-host` worker PID / RSS / heap, repositories on this
 * machine, live PTY terminals, and on-demand redacted daemon logs.
 *
 * Degrades gracefully against `N-1` daemons (`v0.7.0` / `v0.8.0`) that omit host RAM / CPU load fields.
 */
import {
	ChevronDown,
	ChevronRight,
	Cpu,
	Folder,
	FolderGit2,
	FolderPlus,
	GitBranch,
	HardDrive,
	MemoryStick,
	Network,
	Plus,
	RefreshCw,
	Settings,
	Square,
	Terminal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { ScrollRootContext } from "../../components/Layout";
import { SandboxDiagnosticRow } from "../../components/settings/NodeSandboxSettingsPanel";
import { Callout, cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import { agentLabel, homePath, type NodesClient, type NodeView, paneLabel } from "../client";
import {
	type AgentInfo,
	type Checkout,
	type ClientRole,
	type NodeDiagnosticsResult,
	type NodeDiskUsage,
	type NodeWorkerDiagnostic,
	sanitize,
	type TerminalInfo,
} from "../contract";
import { tip } from "../chrome/Tooltips";
import { agentInboxKey, cutOffByRestart, NODE_STATE_LABELS, nodeLinkState, shortAgo } from "./inbox";
import { StatusGlyph, WorkingRing } from "./status";

const POLL_INTERVAL_MS = 5_000;

export function formatBytes(bytes: number | undefined): string {
	if (bytes === undefined || !Number.isFinite(bytes)) return "—";
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
	if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MiB`;
	if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KiB`;
	return `${Math.round(bytes)} B`;
}

function isKnownWorkerRss(bytes: number | undefined): bytes is number {
	return typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0;
}

export function formatWorkerRss(bytes: number | undefined): string {
	return isKnownWorkerRss(bytes) ? formatBytes(bytes) : "—";
}

export function formatDurationMs(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
	const seconds = Math.floor(ms / 1000);
	const d = Math.floor(seconds / 86_400);
	const h = Math.floor((seconds % 86_400) / 3_600);
	const m = Math.floor((seconds % 3_600) / 60);
	if (d > 0) return `${d}d ${h}h`;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m`;
	return `${Math.floor(seconds % 60)}s`;
}

function shortenCpuModel(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	return raw
		.replace(/\((?:R|TM|C)\)/gi, "")
		.replace(/\b(?:CPU|Processor)\b/gi, "")
		.replace(/\s+@\s+[\d.]+\s*[GM]Hz/gi, "")
		.replace(/\s+/g, " ")
		.trim();
}

function MeterBar({ ratio, tone }: { ratio: number; tone?: "default" | "warn" | "danger" }) {
	const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
	const resolvedTone = tone ?? (clamped >= 0.9 ? "danger" : clamped >= 0.78 ? "warn" : "default");
	return (
		<div className="h-[4px] w-full overflow-hidden rounded-full bg-soft" aria-hidden="true">
			<div
				className={cx(
					"h-full rounded-full transition-[width] duration-[200ms]",
					resolvedTone === "danger" ? "bg-red-glyph" : resolvedTone === "warn" ? "bg-yellow-glyph" : "bg-accent",
				)}
				style={{ width: `${Math.round(clamped * 100)}%` }}
			/>
		</div>
	);
}

function isAgentActive(agent: AgentInfo): boolean {
	return agent.runState === "running" || agent.runState === "queued" || agent.runState === "waiting_approval" || agent.runState === "waiting_input";
}

function agentSortRank(agent: AgentInfo): number {
	if (cutOffByRestart(agent)) return 0;
	if (agent.runState === "waiting_approval" || agent.runState === "waiting_input") return 0;
	if (agent.runState === "running" || agent.runState === "queued") return 1;
	if (agent.runState === "interrupted") return 2;
	if (agent.runState === "idle") return 3;
	return 4;
}

function agentStateLabel(agent: AgentInfo): { text: string; tone: "green" | "yellow" | "red" | "blue" | "muted" } {
	switch (agent.runState) {
		case "running":
			return { text: "Running", tone: "blue" };
		case "queued":
			return { text: "Queued", tone: "blue" };
		case "waiting_approval":
		case "waiting_input":
			return { text: "Needs you", tone: "yellow" };
		case "interrupted":
			return { text: "Interrupted", tone: "red" };
		case "hibernated":
			return { text: "Hibernated", tone: "muted" };
		default:
			return { text: "Idle", tone: "muted" };
	}
}

export interface MachineCanvasProps {
	nodeView: NodeView;
	client: NodesClient | null;
	home: string;
	canAgent: boolean;
	clientRole?: ClientRole;
	onSelectAgent: (key: string) => void;
	onStopAgent?: (nodeId: string, agentId: string) => void;
	onNewThread?: (nodeId: string, place?: string) => void;
	onNewTerminal?: (nodeId: string, place?: string) => void;
	onSelectTerminal?: (nodeId: string, terminalId: string) => void;
	onSelectCheckout?: (nodeId: string, checkout: Checkout) => void;
	onAddCheckout?: (nodeId: string) => void;
	onCloneCheckout?: (nodeId: string) => void;
	onOpenSettings?: (nodeId: string) => void;
	/** Optional polling interval override (primarily for tests). */
	pollIntervalMs?: number;
}

export function MachineCanvas({
	nodeView,
	client,
	home,
	canAgent,
	clientRole,
	onSelectAgent,
	onStopAgent,
	onNewThread,
	onNewTerminal,
	onSelectTerminal,
	onSelectCheckout,
	onAddCheckout,
	onCloneCheckout,
	onOpenSettings,
	pollIntervalMs = POLL_INTERVAL_MS,
}: MachineCanvasProps) {
	const nodeId = nodeView.info.id;
	const state = nodeLinkState(nodeView);
	const online = state === "online";
	const welcome = nodeView.link.kind === "ready" ? nodeView.link.welcome : undefined;
	const isAdmin = clientRole === "admin";

	const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
	const [diagnostics, setDiagnostics] = useState<NodeDiagnosticsResult | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
	const [agentFilter, setAgentFilter] = useState<"all" | "active">("all");
	const [logsOpen, setLogsOpen] = useState(false);

	const inFlightRef = useRef(false);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const fetchDiagnostics = useCallback(
		async (opts: { includeLogs?: boolean; silent?: boolean } = {}) => {
			if (!client || !online || inFlightRef.current) return;
			inFlightRef.current = true;
			if (!opts.silent) setLoading(true);
			try {
				const res = await client.nodeDiagnostics(nodeId, Boolean(isAdmin && opts.includeLogs));
				if (!mountedRef.current) return;
				setDiagnostics(res.diagnostics);
				setError(null);
				setLastUpdatedAt(Date.now());
			} catch (cause) {
				if (!mountedRef.current) return;
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				inFlightRef.current = false;
				if (mountedRef.current && !opts.silent) setLoading(false);
			}
		},
		[client, isAdmin, nodeId, online],
	);

	// Reset diagnostics when switching to a different machine and fetch immediately.
	useEffect(() => {
		setDiagnostics(null);
		setError(null);
		setLastUpdatedAt(null);
		setLogsOpen(false);
		if (!online || !client) return;
		void fetchDiagnostics({ includeLogs: false, silent: false });
	}, [client, fetchDiagnostics, nodeId, online]);

	// Periodic live refresh while visible.
	useEffect(() => {
		if (!online || !client || pollIntervalMs <= 0) return;
		const timer = setInterval(() => {
			void fetchDiagnostics({ includeLogs: logsOpen, silent: true });
		}, pollIntervalMs);
		return () => clearInterval(timer);
	}, [client, fetchDiagnostics, logsOpen, online, pollIntervalMs]);

	const handleToggleLogs = () => {
		const next = !logsOpen;
		setLogsOpen(next);
		if (next) void fetchDiagnostics({ includeLogs: true, silent: false });
	};

	const visibleAgents = useMemo(() => {
		const list = (nodeView.agents ?? []).filter((a) => !a.archived && a.kind !== "conversation");
		return [...list].sort((a, b) => {
			const rankDiff = agentSortRank(a) - agentSortRank(b);
			if (rankDiff !== 0) return rankDiff;
			return (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0);
		});
	}, [nodeView.agents]);

	const workerByAgentId = useMemo(() => {
		const map = new Map<string, NodeWorkerDiagnostic>();
		for (const worker of diagnostics?.workers ?? []) {
			if (worker.agentId) map.set(worker.agentId, worker);
			map.set(worker.rootSessionId, worker);
		}
		return map;
	}, [diagnostics?.workers]);

	const activeAgentCount = useMemo(() => visibleAgents.filter(isAgentActive).length, [visibleAgents]);
	const waitingAgentCount = useMemo(() => visibleAgents.filter((a) => a.runState === "waiting_approval" || cutOffByRestart(a)).length, [visibleAgents]);
	const filteredAgents = useMemo(
		() => (agentFilter === "active" ? visibleAgents.filter(isAgentActive) : visibleAgents),
		[agentFilter, visibleAgents],
	);

	const checkouts = nodeView.checkouts ?? [];
	const liveTerminals = useMemo(
		() => (nodeView.terminals ?? []).filter((t) => t.exited === undefined),
		[nodeView.terminals],
	);
	const agentsByCheckout = useMemo(() => {
		const counts = new Map<string, number>();
		for (const agent of visibleAgents) {
			if (agent.checkoutId) counts.set(agent.checkoutId, (counts.get(agent.checkoutId) ?? 0) + 1);
		}
		return counts;
	}, [visibleAgents]);

	// Resource calculations
	const workerRssSummary = useMemo(() => {
		const workers = diagnostics?.workers ?? [];
		let knownCount = 0;
		let totalBytes = 0;
		for (const w of workers) {
			if (isKnownWorkerRss(w.rssBytes)) {
				knownCount += 1;
				totalBytes += w.rssBytes;
			}
		}
		return {
			workerCount: workers.length,
			knownCount,
			totalBytes: knownCount > 0 ? totalBytes : undefined,
		};
	}, [diagnostics?.workers]);
	const workersRssTotal = workerRssSummary.totalBytes ?? 0;
	const daemonRss = diagnostics?.daemonRssBytes;
	const hasHostMem =
		diagnostics?.hostTotalMemBytes !== undefined &&
		diagnostics.hostTotalMemBytes > 0 &&
		diagnostics.hostFreeMemBytes !== undefined;
	const hostUsedMem = hasHostMem ? Math.max(0, diagnostics!.hostTotalMemBytes! - diagnostics!.hostFreeMemBytes!) : undefined;
	const hostMemRatio = hasHostMem ? hostUsedMem! / diagnostics!.hostTotalMemBytes! : undefined;

	const primaryDisk: NodeDiskUsage | undefined = diagnostics?.disks[0];
	const extraDisks = (diagnostics?.disks ?? []).slice(1);
	const primaryDiskUsedRatio = primaryDisk ? Math.max(0, Math.min(1, 1 - primaryDisk.freePercent / 100)) : undefined;

	const load1 = diagnostics?.loadAvg?.[0];
	const cpuLoadRatio =
		load1 !== undefined && diagnostics?.cpuCount && diagnostics.cpuCount > 0 ? load1 / diagnostics.cpuCount : undefined;
	const cpuShort = shortenCpuModel(diagnostics?.cpuModel);

	const osArch = diagnostics ? `${diagnostics.os}/${diagnostics.arch}` : undefined;
	const daemonVer = diagnostics?.daemonVersion ?? welcome?.version ?? nodeView.info.version;
	const lingerDisabled = diagnostics?.lingerStatus === "disabled";
	const anyLowSpace = (diagnostics?.disks ?? []).some((d) => d.lowSpace || d.freePercent < 10);
	const now = Date.now();

	return (
		<div
			ref={setScrollRoot}
			className="min-h-0 flex-1 overflow-y-auto scroll-stable bg-page text-ink"
			data-machine-canvas={nodeId}
			data-scroll-root=""
		>
			<ScrollRootContext.Provider value={scrollRoot}>
				<div className="mx-auto w-full max-w-[1040px] space-y-6 px-6 py-6 pb-20">
					{/* Header */}
					<header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-5">
						<div className="min-w-0 space-y-1.5">
							<div className="flex flex-wrap items-center gap-2.5">
								<span
									className={cx(
										"size-[8px] shrink-0 rounded-full",
										online
											? "bg-green-glyph"
											: state === "error"
												? "bg-red-glyph"
												: state === "connecting"
													? "bg-yellow-glyph"
													: "bg-subtle",
									)}
									aria-hidden="true"
								/>
								<h1 className="truncate text-heading font-semibold text-ink" data-machine-title="">
									{nodeView.info.name}
								</h1>
								<span
									className={cx(
										"rounded-xs px-1.5 py-0.5 text-meta font-medium",
										online ? "bg-green-soft text-green" : state === "error" ? "bg-red-soft text-red" : "bg-soft text-muted",
									)}
									data-machine-status={state}
								>
									{NODE_STATE_LABELS[state]}
								</span>
							</div>

							<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-meta text-subtle tnum">
								{nodeView.info.host && <span>{sanitize(nodeView.info.host)}</span>}
								{osArch && (
									<>
										<span aria-hidden="true">·</span>
										<span>{osArch}</span>
									</>
								)}
								{daemonVer && (
									<>
										<span aria-hidden="true">·</span>
										<span>pika-node v{sanitize(daemonVer)}</span>
									</>
								)}
								{diagnostics?.nodeVersion && (
									<>
										<span aria-hidden="true">·</span>
										<span>Node {diagnostics.nodeVersion}</span>
									</>
								)}
								{diagnostics?.uptimeMs !== undefined && (
									<>
										<span aria-hidden="true">·</span>
										<span>daemon up {formatDurationMs(diagnostics.uptimeMs)}</span>
									</>
								)}
								{lastUpdatedAt && (
									<>
										<span aria-hidden="true">·</span>
										<span className="font-sans text-meta text-subtle" data-machine-updated="">
											updated {shortAgo(lastUpdatedAt, now) === "now" ? "just now" : `${shortAgo(lastUpdatedAt, now)} ago`}
										</span>
									</>
								)}
							</div>
						</div>

						<div className="flex shrink-0 flex-wrap items-center gap-1.5">
							{online && canAgent && onNewThread && (
								<Button type="button" variant="default" size="sm" onClick={() => onNewThread(nodeId)} data-machine-new-thread-btn="">
									<Plus {...uiIcon(14)} />
									<span>New thread</span>
								</Button>
							)}
							{online && onNewTerminal && (
								<Button type="button" variant="outline" size="sm" onClick={() => onNewTerminal(nodeId)} data-machine-new-terminal-btn="">
									<Terminal {...uiIcon(14)} />
									<span>Shell</span>
								</Button>
							)}
							{online && client && (
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={loading}
									aria-busy={loading}
									onClick={() => void fetchDiagnostics({ includeLogs: logsOpen, silent: false })}
									data-machine-refresh-btn=""
								>
									<RefreshCw {...uiIcon(14)} />
									<span>Refresh</span>
								</Button>
							)}
							{onOpenSettings && (
								<Button type="button" variant="ghost" size="sm" onClick={() => onOpenSettings(nodeId)} data-machine-settings-btn="">
									<Settings {...uiIcon(14)} />
									<span>Settings</span>
								</Button>
							)}
						</div>
					</header>

					{/* Warnings */}
					{error && <Callout tone="red">{error}</Callout>}
					{anyLowSpace && (
						<Callout tone="red" title="Low disk space">
							At least one monitored mount on {nodeView.info.name} has less than 10% free space remaining.
						</Callout>
					)}
					{lingerDisabled && (
						<Callout tone="yellow" title="Linux user linger is disabled">
							Background agents stop when your SSH or desktop session exits unless linger is enabled. Run{" "}
							<code className="code-chip">loginctl enable-linger $USER</code> on {nodeView.info.name}.
						</Callout>
					)}

					{/* Resource Usage Strip */}
					<section aria-label="Resource usage" data-machine-resources="">
						<div className="grid grid-cols-1 divide-y divide-line overflow-hidden rounded-sm border border-line bg-raised sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
							{/* Memory */}
							<div className="flex flex-col justify-between gap-2 px-4 py-3.5 sm:border-b sm:border-line lg:border-b-0" data-metric="memory">
								<div className="flex items-center justify-between gap-2 text-meta font-medium text-muted">
									<span className="inline-flex items-center gap-1.5">
										<MemoryStick {...uiIcon(14)} className="text-subtle" />
										Memory
									</span>
									{hostMemRatio !== undefined && (
										<span className="font-mono text-subtle tnum">{Math.round(hostMemRatio * 100)}%</span>
									)}
								</div>
								<div className="font-mono text-ui font-semibold text-ink tnum">
									{hasHostMem
										? `${formatBytes(hostUsedMem)} / ${formatBytes(diagnostics!.hostTotalMemBytes)}`
										: daemonRss !== undefined
											? formatBytes(daemonRss + workersRssTotal)
											: loading
												? "Loading…"
												: "—"}
								</div>
								{hostMemRatio !== undefined && <MeterBar ratio={hostMemRatio} />}
								<div className="truncate text-meta text-subtle tnum">
									{daemonRss !== undefined
										? `Daemon ${formatBytes(daemonRss)}${
												workerRssSummary.totalBytes !== undefined
													? ` · Workers ${formatBytes(workerRssSummary.totalBytes)}`
													: workerRssSummary.workerCount > 0
														? " · Workers —"
														: ""
											}`
										: "Waiting for diagnostics"}
								</div>
							</div>

							{/* CPU / Load */}
							<div className="flex flex-col justify-between gap-2 px-4 py-3.5 sm:border-b sm:border-l sm:border-line lg:border-b-0 lg:border-l-0" data-metric="cpu">
								<div className="flex items-center justify-between gap-2 text-meta font-medium text-muted">
									<span className="inline-flex items-center gap-1.5">
										<Cpu {...uiIcon(14)} className="text-subtle" />
										{diagnostics?.loadAvg ? "CPU Load" : "Runtime"}
									</span>
									{diagnostics?.cpuCount !== undefined && (
										<span className="font-mono text-subtle tnum">{diagnostics.cpuCount} cores</span>
									)}
								</div>
								<div className="font-mono text-ui font-semibold text-ink tnum">
									{diagnostics?.loadAvg
										? diagnostics.loadAvg.map((v) => v.toFixed(2)).join(" · ")
										: diagnostics
											? `${diagnostics.workers.length} ${diagnostics.workers.length === 1 ? "worker" : "workers"}`
											: loading
												? "Loading…"
												: "—"}
								</div>
								{cpuLoadRatio !== undefined && <MeterBar ratio={cpuLoadRatio} />}
								<div className="truncate text-meta text-subtle tnum" {...(cpuShort ? tip(cpuShort) : {})}>
									{diagnostics?.loadAvg
										? [
												cpuShort,
												diagnostics.activeProcessesCount > 0 ? `${diagnostics.activeProcessesCount} procs` : undefined,
											]
												.filter(Boolean)
												.join(" · ") || "1m · 5m · 15m avg"
										: diagnostics
											? `${diagnostics.activeProcessesCount} active processes`
											: "Waiting for diagnostics"}
								</div>
							</div>

							{/* Disk */}
							<div className="flex flex-col justify-between gap-2 px-4 py-3.5" data-metric="disk">
								<div className="flex items-center justify-between gap-2 text-meta font-medium text-muted">
									<span className="inline-flex items-center gap-1.5">
										<HardDrive {...uiIcon(14)} className="text-subtle" />
										Disk
									</span>
									{primaryDisk && (
										<span
											className={cx(
												"font-mono tnum",
												primaryDisk.lowSpace ? "font-semibold text-red" : "text-subtle",
											)}
										>
											{primaryDisk.freePercent.toFixed(0)}% free
										</span>
									)}
								</div>
								<div className="font-mono text-ui font-semibold text-ink tnum">
									{primaryDisk
										? `${formatBytes(primaryDisk.freeBytes)} free`
										: loading
											? "Loading…"
											: "—"}
								</div>
								{primaryDiskUsedRatio !== undefined && (
									<MeterBar
										ratio={primaryDiskUsedRatio}
										tone={primaryDisk?.lowSpace ? "danger" : primaryDiskUsedRatio >= 0.85 ? "warn" : "default"}
									/>
								)}
								<div className="truncate font-mono text-meta text-subtle tnum" {...(primaryDisk ? tip(primaryDisk.path) : {})}>
									{primaryDisk
										? `${homePath(sanitize(primaryDisk.path), home)} · ${formatBytes(primaryDisk.totalBytes)}`
										: "No mounts reported"}
								</div>
							</div>

							{/* Network & Link */}
							<div className="flex flex-col justify-between gap-2 px-4 py-3.5 sm:border-l sm:border-line lg:border-l-0" data-metric="network">
								<div className="flex items-center justify-between gap-2 text-meta font-medium text-muted">
									<span className="inline-flex items-center gap-1.5">
										<Network {...uiIcon(14)} className="text-subtle" />
										Link
									</span>
									<span className="font-mono text-subtle">{diagnostics?.iceCandidateType ?? "Plane 1"}</span>
								</div>
								<div className="font-mono text-ui font-semibold text-ink tnum">
									{diagnostics?.rttMs !== undefined
										? `${diagnostics.rttMs} ms`
										: online
											? "Connected"
											: NODE_STATE_LABELS[state]}
								</div>
								<div className="truncate text-meta text-subtle tnum">
									{diagnostics?.hostUptimeSec !== undefined
										? `Host up ${formatDurationMs(diagnostics.hostUptimeSec * 1000)}`
										: diagnostics
											? `${liveTerminals.length} live ${liveTerminals.length === 1 ? "shell" : "shells"} · ${checkouts.length} ${checkouts.length === 1 ? "repo" : "repos"}`
											: "E2E channel active"}
								</div>
							</div>
						</div>
					</section>

					{diagnostics?.sandbox && (
						<section className="space-y-2" data-machine-sandbox="">
							<h2 className="text-ui font-semibold text-ink">Command sandbox</h2>
							<SandboxDiagnosticRow diagnostic={diagnostics.sandbox} />
						</section>
					)}

					{/* Running & Active Agents */}
					<section aria-labelledby="machine-agents-heading" data-machine-agents="">
						<div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
							<div className="flex items-center gap-2.5">
								<h2 id="machine-agents-heading" className="text-ui font-semibold text-ink">
									Agents
								</h2>
								<span className="text-meta text-subtle tnum">
									{activeAgentCount > 0 ? `${activeAgentCount} active` : "0 active"}
									{waitingAgentCount > 0 ? ` · ${waitingAgentCount} needs you` : ""}
									{visibleAgents.length > activeAgentCount ? ` · ${visibleAgents.length} total` : ""}
								</span>
							</div>

							<div className="flex items-center gap-2">
								{visibleAgents.length > 0 && (
									<div className="inline-flex rounded-sm bg-soft p-0.5 text-meta" role="tablist" aria-label="Filter agents">
										<button
											type="button"
											role="tab"
											aria-selected={agentFilter === "all"}
											onClick={() => setAgentFilter("all")}
											className={cx(
												"h-6 rounded-xs px-2 font-medium transition-colors",
												agentFilter === "all" ? "bg-raised text-ink" : "text-muted hover:text-ink",
											)}
										>
											All ({visibleAgents.length})
										</button>
										<button
											type="button"
											role="tab"
											aria-selected={agentFilter === "active"}
											onClick={() => setAgentFilter("active")}
											className={cx(
												"h-6 rounded-xs px-2 font-medium transition-colors",
												agentFilter === "active" ? "bg-raised text-ink" : "text-muted hover:text-ink",
											)}
										>
											Active ({activeAgentCount})
										</button>
									</div>
								)}
							</div>
						</div>

						{filteredAgents.length === 0 ? (
							<div className="flex items-center justify-between gap-3 rounded-sm border border-line bg-raised px-4 py-3 text-ui text-muted">
								<span>
									{agentFilter === "active"
										? `No agents currently running on ${nodeView.info.name}.`
										: `No agents on ${nodeView.info.name} yet.`}
								</span>
								{online && canAgent && onNewThread && (
									<button
										type="button"
										onClick={() => onNewThread(nodeId)}
										className="shrink-0 text-ui font-medium text-accent hover:underline"
									>
										Start a thread →
									</button>
								)}
							</div>
						) : (
							<ul className="divide-y divide-line overflow-hidden rounded-sm border border-line bg-raised">
								{filteredAgents.map((agent) => {
									const worker = workerByAgentId.get(agent.agentId) ?? (agent.rootSessionId ? workerByAgentId.get(agent.rootSessionId) : undefined);
									const badge = agentStateLabel(agent);
									const running = isAgentActive(agent);
									const key = agentInboxKey(nodeId, agent.agentId);
									const cwdDisplay = agent.projectName?.trim() || homePath(sanitize(agent.cwd), home);
									const updatedTs = agent.updatedAt ?? agent.createdAt;
									return (
										<li
											key={agent.agentId}
											className="group flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-hover/60"
											data-machine-agent-row={agent.agentId}
										>
											<button
												type="button"
												onClick={() => onSelectAgent(key)}
												className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:underline"
											>
												<span className="inline-flex size-4 shrink-0 items-center justify-center">
													{agent.runState === "running" || agent.runState === "queued" ? (
														<WorkingRing size={14} />
													) : agent.runState === "waiting_approval" || agent.runState === "waiting_input" ? (
														<StatusGlyph mark="waiting" size={14} />
													) : agent.runState === "interrupted" ? (
														<StatusGlyph mark="error" size={14} />
													) : (
														<span className="size-[6px] rounded-full bg-subtle/50" aria-hidden="true" />
													)}
												</span>
												<span className="min-w-0 flex-1">
													<span className="flex items-center gap-2">
														<span className="truncate text-ui font-medium text-ink">{agentLabel(agent, home)}</span>
														<span
															className={cx(
																"shrink-0 rounded-xs px-1.5 py-0.5 text-meta font-medium",
																badge.tone === "blue"
																	? "bg-blue-soft text-blue"
																	: badge.tone === "yellow"
																		? "bg-yellow-soft text-yellow"
																		: badge.tone === "red"
																			? "bg-red-soft text-red"
																			: "bg-soft text-subtle",
															)}
														>
															{badge.text}
														</span>
													</span>
													<span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-meta text-subtle">
														<span className="max-w-[260px] truncate font-mono">{cwdDisplay}</span>
														{agent.model && (
															<>
																<span aria-hidden="true">·</span>
																<span className="font-mono">{sanitize(agent.model)}</span>
															</>
														)}
														{updatedTs && (
															<>
																<span aria-hidden="true">·</span>
																<span className="tnum">{shortAgo(updatedTs, now)}</span>
															</>
														)}
														{cutOffByRestart(agent)?.doing && (
															<>
																<span aria-hidden="true">·</span>
																<span className="max-w-[320px] truncate" data-machine-agent-doing="">{cutOffByRestart(agent)?.doing}</span>
															</>
														)}
													</span>
												</span>
											</button>

											{worker && (
												<div className="hidden shrink-0 items-center gap-3 font-mono text-meta text-muted tnum sm:flex" data-machine-agent-worker={worker.pid}>
													<span {...tip(`Worker PID ${worker.pid}`)}>PID {worker.pid}</span>
													<span
														data-machine-agent-rss={worker.agentId ?? worker.rootSessionId}
														{...tip(
															isKnownWorkerRss(worker.rssBytes)
																? worker.heapUsedBytes !== undefined && worker.heapUsedBytes > 0
																	? `Heap ${formatBytes(worker.heapUsedBytes)}`
																	: "Worker RSS"
																: "Worker RSS unavailable",
														)}
													>
														{formatWorkerRss(worker.rssBytes)}
													</span>
												</div>
											)}

											{running && onStopAgent && (
												<Button
													type="button"
													variant="ghost"
													size="sm"
													aria-label={`Stop ${agentLabel(agent, home)}`}
													onClick={() => onStopAgent(nodeId, agent.agentId)}
													className="h-7 px-2 text-muted hover:text-red"
													data-machine-agent-stop={agent.agentId}
												>
													<Square {...uiIcon(14)} />
													<span>Stop</span>
												</Button>
											)}
										</li>
									);
								})}
							</ul>
						)}
					</section>

					{/* Repositories & Live Terminals */}
					<div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
						{/* Repositories */}
						<section aria-labelledby="machine-repos-heading" data-machine-repos="">
							<div className="mb-2.5 flex items-center justify-between gap-2">
								<div className="flex items-center gap-2">
									<h2 id="machine-repos-heading" className="text-ui font-semibold text-ink">
										Repositories
									</h2>
									<span className="text-meta text-subtle tnum">{checkouts.length}</span>
								</div>
								{online && (onAddCheckout || onCloneCheckout) && (
									<div className="flex items-center gap-2 text-meta">
										{onAddCheckout && (
											<button
												type="button"
												onClick={() => onAddCheckout(nodeId)}
												className="inline-flex items-center gap-1 font-medium text-muted hover:text-ink"
												data-machine-add-repo=""
											>
												<FolderPlus {...uiIcon(14)} />
												<span>Add</span>
											</button>
										)}
										{onCloneCheckout && (
											<button
												type="button"
												onClick={() => onCloneCheckout(nodeId)}
												className="inline-flex items-center gap-1 font-medium text-muted hover:text-ink"
												data-machine-clone-repo=""
											>
												<GitBranch {...uiIcon(14)} />
												<span>Clone</span>
											</button>
										)}
									</div>
								)}
							</div>

							{checkouts.length === 0 ? (
								<div className="rounded-sm border border-line bg-raised px-4 py-3 text-meta text-muted">
									<p>No repositories added on {nodeView.info.name} yet.</p>
									{online && (onAddCheckout || onCloneCheckout) && (
										<div className="mt-2 flex flex-wrap items-center gap-3">
											{onAddCheckout && (
												<button
													type="button"
													onClick={() => onAddCheckout(nodeId)}
													className="font-medium text-accent hover:underline"
												>
													Add Existing Repository…
												</button>
											)}
											{onCloneCheckout && (
												<button
													type="button"
													onClick={() => onCloneCheckout(nodeId)}
													className="text-muted hover:text-ink hover:underline"
												>
													Clone or create…
												</button>
											)}
										</div>
									)}
								</div>
							) : (
								<ul className="divide-y divide-line overflow-hidden rounded-sm border border-line bg-raised">
									{checkouts.map((checkout) => {
										const repoAgents = agentsByCheckout.get(checkout.id) ?? 0;
										const mainWt = checkout.worktrees?.find((w) => w.isMain) ?? checkout.worktrees?.[0];
										const wtCount = checkout.worktrees?.length ?? 0;
										return (
											<li key={checkout.id} data-machine-checkout={checkout.id}>
												<button
													type="button"
													onClick={() => onSelectCheckout?.(nodeId, checkout)}
													className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60"
												>
													{checkout.kind === "git" ? (
														<FolderGit2 {...uiIcon(14)} className="shrink-0 text-subtle" />
													) : (
														<Folder {...uiIcon(14)} className="shrink-0 text-subtle" />
													)}
													<span className="min-w-0 flex-1">
														<span className="flex items-center gap-2">
															<span className="truncate text-ui font-medium text-ink">{sanitize(checkout.name)}</span>
															{mainWt?.branch && (
																<span className="max-w-[110px] truncate font-mono text-meta text-subtle">
																	{sanitize(mainWt.branch)}
																</span>
															)}
														</span>
														<span className="block truncate font-mono text-meta text-subtle">
															{homePath(sanitize(checkout.path), home)}
														</span>
													</span>
													<span className="shrink-0 text-meta text-subtle tnum">
														{repoAgents > 0 ? `${repoAgents} ${repoAgents === 1 ? "agent" : "agents"}` : wtCount > 1 ? `${wtCount} wt` : ""}
													</span>
												</button>
											</li>
										);
									})}
								</ul>
							)}
						</section>

						{/* Live Terminals & Extra Disks */}
						<section aria-labelledby="machine-terminals-heading" className="space-y-4" data-machine-terminals="">
							<div>
								<div className="mb-2.5 flex items-center justify-between gap-2">
									<div className="flex items-center gap-2">
										<h2 id="machine-terminals-heading" className="text-ui font-semibold text-ink">
											Live terminals
										</h2>
										<span className="text-meta text-subtle tnum">{liveTerminals.length}</span>
									</div>
									{online && onNewTerminal && (
										<button
											type="button"
											onClick={() => onNewTerminal(nodeId)}
											className="inline-flex items-center gap-1 text-ui font-medium text-muted hover:text-ink"
										>
											<Plus {...uiIcon(14)} />
											<span>New shell</span>
										</button>
									)}
								</div>

								{liveTerminals.length === 0 ? (
									<div className="rounded-sm border border-line bg-raised px-4 py-3 text-meta text-muted">
										No live terminals running.
									</div>
								) : (
									<ul className="divide-y divide-line overflow-hidden rounded-sm border border-line bg-raised">
										{liveTerminals.map((term: TerminalInfo) => (
											<li key={term.terminalId} data-machine-terminal={term.terminalId}>
												<button
													type="button"
													onClick={() => onSelectTerminal?.(nodeId, term.terminalId)}
													className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60"
												>
													<Terminal {...uiIcon(14)} className="shrink-0 text-subtle" />
													<span className="min-w-0 flex-1">
														<span className="block truncate text-ui font-medium text-ink">{paneLabel(term)}</span>
														<span className="block truncate font-mono text-meta text-subtle">
															{homePath(sanitize(term.cwd), home)}
														</span>
													</span>
													<span className="shrink-0 font-mono text-meta text-subtle tnum">PID {term.pid}</span>
												</button>
											</li>
										))}
									</ul>
								)}
							</div>

							{extraDisks.length > 0 && (
								<div>
									<h3 className="mb-2 text-meta font-medium text-muted">Other mounts</h3>
									<ul className="divide-y divide-line overflow-hidden rounded-sm border border-line bg-raised text-meta tnum">
										{extraDisks.map((disk) => (
											<li key={disk.path} className="flex items-center justify-between gap-3 px-3.5 py-2">
												<span className="min-w-0 truncate font-mono text-muted">{homePath(sanitize(disk.path), home)}</span>
												<span className={cx("shrink-0 font-mono", disk.lowSpace ? "font-semibold text-red" : "text-ink")}>
													{formatBytes(disk.freeBytes)} free ({disk.freePercent.toFixed(0)}%)
												</span>
											</li>
										))}
									</ul>
								</div>
							)}
						</section>
					</div>

					{/* Collapsible Redacted Daemon Logs (Admin only) */}
					{online && isAdmin && (
						<section className="border-t border-line pt-4" data-machine-logs="">
							<button
								type="button"
								aria-expanded={logsOpen}
								onClick={handleToggleLogs}
								className="inline-flex items-center gap-1.5 text-ui font-medium text-muted hover:text-ink"
								data-machine-logs-toggle=""
							>
								{logsOpen ? <ChevronDown {...uiIcon(14)} /> : <ChevronRight {...uiIcon(14)} />}
								<span>Daemon logs (redacted, &le; 64 KiB)</span>
							</button>
							{logsOpen && (
								<div className="mt-2.5 space-y-3">
									{diagnostics?.logs?.daemonLog ? (
										<pre className="max-h-64 overflow-auto rounded-sm border border-line bg-code p-3 font-mono text-meta text-ink whitespace-pre-wrap">
											{diagnostics.logs.daemonLog}
										</pre>
									) : (
										<p className="text-talk text-subtle">{loading ? "Loading logs…" : "No daemon log output available."}</p>
									)}
									{diagnostics?.logs?.workerStderr &&
										Object.entries(diagnostics.logs.workerStderr).map(([workerId, stderr]) => (
											<div key={workerId}>
												<div className="mb-1 font-mono text-meta text-muted">worker stderr · {workerId}</div>
												<pre className="max-h-48 overflow-auto rounded-sm border border-line bg-code p-3 font-mono text-meta text-ink whitespace-pre-wrap">
													{stderr}
												</pre>
											</div>
										))}
								</div>
							)}
						</section>
					)}
				</div>
			</ScrollRootContext.Provider>
		</div>
	);
}
