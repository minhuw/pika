/**
 * Whisper-light floating Highlights card for `agent-mode` (`docs/specs/DESIGN.workspace.v2.md` §3.1).
 *
 * Replaces the bottom `AgentLivePanels` strip with a calm 224 px surface displaying only non-empty
 * sections (`Overview`, `Subagents`, `Tasks`, `Changes`) in neutral grayscale with quiet title-case headings.
 */

import { cx } from "../../components/ui";
import { sanitize, type AgentRunState } from "../contract";
import { tip } from "../chrome/Tooltips";
import type { HarnessContextUsage } from "./ComposerDock";
import { formatContextWindow } from "./modelPreferences";

export interface FloatingHighlightsChangedFile {
	path: string;
	insertions?: number;
	deletions?: number;
}

export interface FloatingHighlightsCardProps {
	open: boolean;
	onClose: () => void;
	modeLabel?: string;
	runState?: AgentRunState | string;
	contextUsage?: HarnessContextUsage;
	subagentsTelemetry?: Record<string, unknown>;
	herderRuns?: Readonly<Record<string, Record<string, unknown>>>;
	processes?: readonly Record<string, unknown>[];
	changedFiles?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void;
	className?: string;
}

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

function basenameOf(path: string): string {
	const clean = sanitize(path.trim());
	const parts = clean.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] ?? clean;
}

function formatRunState(state: string): { label: string; dotClass: string } {
	switch (state) {
		case "running":
			return { label: "Working", dotClass: "bg-blue-glyph" };
		case "waiting_input":
			return { label: "Needs input", dotClass: "bg-yellow-glyph" };
		case "waiting_approval":
			return { label: "Waiting approval", dotClass: "bg-yellow-glyph" };
		case "idle":
			return { label: "Idle", dotClass: "bg-subtle" };
		case "interrupted":
			return { label: "Interrupted", dotClass: "bg-yellow-glyph" };
		case "hibernated":
			return { label: "Hibernated", dotClass: "bg-subtle" };
		case "queued":
			return { label: "Queued", dotClass: "bg-muted" };
		default:
			return { label: state, dotClass: "bg-subtle" };
	}
}

function statusDotTone(status: string): string {
	const lower = status.toLowerCase();
	if (lower === "failed" || lower === "error") return "bg-red-glyph";
	if (lower === "done" || lower === "completed" || lower === "ok" || lower === "passed") return "bg-green-glyph";
	if (lower === "waiting" || lower === "waiting_input" || lower === "waiting_approval") return "bg-yellow-glyph";
	if (lower === "running" || lower === "working" || lower === "active") return "bg-blue-glyph";
	return "bg-subtle";
}

function statusTextTone(status: string): string {
	const lower = status.toLowerCase();
	if (lower === "failed" || lower === "error") return "text-red";
	if (lower === "done" || lower === "completed" || lower === "ok" || lower === "passed") return "text-green";
	return "text-subtle";
}

function CloseGlyph() {
	return (
		<svg
			width={12}
			height={12}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0"
			aria-hidden="true"
		>
			<path d="M18 6 6 18M6 6l12 12" />
		</svg>
	);
}

function FileGlyph() {
	return (
		<svg
			width={12.5}
			height={12.5}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			className="shrink-0 opacity-55"
			aria-hidden="true"
		>
			<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5Z" />
			<path d="M14 2v6h6" />
		</svg>
	);
}

function ContextRing({ percent }: { percent: number }) {
	const pct = Math.max(0, Math.min(100, Math.round(percent)));
	const radius = 5;
	const circumference = 2 * Math.PI * radius;
	const dashOffset = circumference * (1 - pct / 100);
	return (
		<svg width={13} height={13} viewBox="0 0 14 14" aria-hidden="true" className="shrink-0 -rotate-90">
			<circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity={0.22} strokeWidth={1.5} />
			<circle
				cx="7"
				cy="7"
				r={radius}
				fill="none"
				stroke="currentColor"
				strokeWidth={1.5}
				strokeLinecap="round"
				strokeDasharray={circumference}
				strokeDashoffset={dashOffset}
			/>
		</svg>
	);
}

function parseSubagents(telemetry: Record<string, unknown> | undefined): {
	nodes: Record<string, unknown>[];
	summaryCount?: number;
} {
	if (!telemetry) return { nodes: [] };
	const listCandidate = telemetry.agents ?? telemetry.nodes ?? telemetry.children ?? telemetry.items;
	if (Array.isArray(listCandidate)) {
		return { nodes: asArray(listCandidate) };
	}
	const count = numOf(telemetry, "active", "running", "count", "total");
	if (count !== undefined && count > 0) {
		return { nodes: [], summaryCount: count };
	}
	return { nodes: [] };
}

function formatDiffStat(insertions: number | undefined, deletions: number | undefined): string {
	const parts: string[] = [];
	if (typeof insertions === "number" && Number.isFinite(insertions) && insertions > 0) {
		parts.push(`+${insertions}`);
	}
	if (typeof deletions === "number" && Number.isFinite(deletions) && deletions > 0) {
		parts.push(`-${deletions}`);
	}
	return parts.join(" ");
}

export function FloatingHighlightsCard({
	open,
	onClose,
	modeLabel,
	runState,
	contextUsage,
	subagentsTelemetry,
	herderRuns,
	processes,
	changedFiles,
	onSelectChangedFile,
	className,
}: FloatingHighlightsCardProps) {
	if (!open) return null;

	const cleanModeLabel = modeLabel?.trim() ? sanitize(modeLabel.trim()) : "";
	const cleanRunState = runState?.trim() ? sanitize(runState.trim()) : "";
	const hasOverview = Boolean(cleanModeLabel || cleanRunState || contextUsage);

	const parsedSubagents = parseSubagents(subagentsTelemetry);
	const hasSubagents = parsedSubagents.nodes.length > 0 || (parsedSubagents.summaryCount ?? 0) > 0;
	const subagentCount = parsedSubagents.nodes.length > 0 ? parsedSubagents.nodes.length : (parsedSubagents.summaryCount ?? 0);

	const herderEntries = herderRuns ? Object.entries(herderRuns) : [];
	const processList = processes ?? [];
	const taskCount = herderEntries.length + processList.length;
	const hasTasks = taskCount > 0;

	const filesList = changedFiles ?? [];
	const hasChanges = filesList.length > 0;

	if (!hasOverview && !hasSubagents && !hasTasks && !hasChanges) return null;

	const firstSection = hasOverview ? "overview" : hasSubagents ? "subagents" : hasTasks ? "tasks" : "changes";

	const closeButton = (
		<button
			type="button"
			onClick={onClose}
			aria-label="Close highlights"
			data-highlights-close=""
			{...tip("Hide highlights")}
			className="flex size-5 items-center justify-center rounded-[5px] text-subtle transition-colors duration-[140ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
		>
			<CloseGlyph />
		</button>
	);

	const runStateInfo = cleanRunState ? formatRunState(cleanRunState) : undefined;
	const contextPct = contextUsage ? Math.max(0, Math.min(100, Math.round(contextUsage.percent))) : undefined;
	const contextTip = contextUsage
		? `Context ${formatContextWindow(contextUsage.tokens) ?? String(contextUsage.tokens)} / ${formatContextWindow(contextUsage.contextWindow) ?? String(contextUsage.contextWindow)} (${contextPct}%)`
		: undefined;

	return (
		<aside
			aria-label="Highlights"
			data-floating-highlights=""
			className={cx(
				"w-[224px] space-y-4 rounded-[12px] border border-line bg-raised p-4 text-[12px] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))] select-none",
				className,
			)}
		>
			{hasOverview && (
				<section className="space-y-1.5" data-highlights-section="overview">
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-[12px] font-medium text-subtle">Overview</h3>
						{firstSection === "overview" && closeButton}
					</div>
					{cleanModeLabel && (
						<div className="flex items-center justify-between gap-2 text-[12.5px]">
							<span className="text-muted">Mode</span>
							<span className="min-w-0 truncate text-ink" data-highlights-mode="">
								{cleanModeLabel}
							</span>
						</div>
					)}
					{runStateInfo && (
						<div className="flex items-center justify-between gap-2 text-[12.5px]">
							<span className="text-muted">Status</span>
							<span className="inline-flex min-w-0 items-center gap-1.5 text-ink" data-highlights-run-state={cleanRunState}>
								<span className={cx("size-[6px] shrink-0 rounded-full", runStateInfo.dotClass)} aria-hidden="true" />
								<span className="truncate">{runStateInfo.label}</span>
							</span>
						</div>
					)}
					{contextUsage && contextPct !== undefined && (
						<div className="flex items-center justify-between gap-2 text-[12.5px]" {...tip(contextTip)} data-highlights-context="">
							<span className="text-muted">Context</span>
							<span className="inline-flex items-center gap-1.5 text-ink tnum">
								<ContextRing percent={contextPct} />
								<span>{contextPct}%</span>
							</span>
						</div>
					)}
				</section>
			)}

			{hasSubagents && (
				<section className="space-y-1" data-highlights-section="subagents">
					<div className="flex items-center justify-between gap-2 pb-0.5">
						<h3 className="text-[12px] font-medium text-subtle">Subagents</h3>
						<div className="flex items-center gap-1.5">
							<span className="text-[11px] text-subtle tnum">{subagentCount}</span>
							{firstSection === "subagents" && closeButton}
						</div>
					</div>
					{parsedSubagents.nodes.length > 0 ? (
						<ul className="space-y-1">
							{parsedSubagents.nodes.map((node, index) => {
								const id = strOf(node, "agentId", "id", "sessionId") || `sub-${index}`;
								const label = strOf(node, "name", "description", "agentType", "role") || id;
								const state = strOf(node, "state", "status", "runState") || "running";
								return (
									<li key={id} className="flex items-center justify-between gap-2 py-0.5 text-[12px]" data-highlights-subagent={id}>
										<span className="inline-flex min-w-0 items-center gap-1.5 text-ink">
											<span className={cx("size-[5px] shrink-0 rounded-full", statusDotTone(state))} aria-hidden="true" />
											<span className="truncate">{label}</span>
										</span>
										<span className={cx("shrink-0 text-[11px]", statusTextTone(state))}>{state}</span>
									</li>
								);
							})}
						</ul>
					) : (
						<div className="flex items-center justify-between gap-2 text-[12px]">
							<span className="text-muted">Active</span>
							<span className="text-ink tnum">{subagentCount}</span>
						</div>
					)}
				</section>
			)}

			{hasTasks && (
				<section className="space-y-1" data-highlights-section="tasks">
					<div className="flex items-center justify-between gap-2 pb-0.5">
						<h3 className="text-[12px] font-medium text-subtle">Tasks</h3>
						<div className="flex items-center gap-1.5">
							<span className="text-[11px] text-subtle tnum">{taskCount}</span>
							{firstSection === "tasks" && closeButton}
						</div>
					</div>
					<ul className="space-y-1">
						{herderEntries.map(([runId, payload]) => {
							const cleanRunId = sanitize(runId);
							const title = strOf(payload, "title", "goal", "phase") || cleanRunId;
							const status = strOf(payload, "status", "state") || "running";
							const completed = numOf(payload, "completedSteps", "completed");
							const total = numOf(payload, "totalSteps", "total");
							const trailing = completed !== undefined && total !== undefined ? `${completed}/${total}` : status;
							return (
								<li key={cleanRunId} className="flex items-center justify-between gap-2 py-0.5 text-[12px]" data-highlights-herder={cleanRunId}>
									<span className="inline-flex min-w-0 items-center gap-1.5 text-ink">
										<span className={cx("size-[5px] shrink-0 rounded-full", statusDotTone(status))} aria-hidden="true" />
										<span className="truncate">{title}</span>
									</span>
									<span className={cx("shrink-0 font-mono text-[11px] tnum", statusTextTone(status))}>{trailing}</span>
								</li>
							);
						})}
						{processList.map((proc, index) => {
							const id = strOf(proc, "id", "name") || `proc-${index}`;
							const label = strOf(proc, "name", "command", "label") || id;
							const status = strOf(proc, "status", "state") || "running";
							return (
								<li key={id} className="flex items-center justify-between gap-2 py-0.5 text-[12px]" data-highlights-process={id}>
									<span className="min-w-0 truncate font-mono text-[11.5px] text-ink">{label}</span>
									<span className={cx("shrink-0 font-mono text-[11px]", statusTextTone(status))}>{status}</span>
								</li>
							);
						})}
					</ul>
				</section>
			)}

			{hasChanges && (
				<section className="space-y-1" data-highlights-section="changes">
					<div className="flex items-center justify-between gap-2 pb-0.5">
						<h3 className="text-[12px] font-medium text-subtle">Changes</h3>
						<div className="flex items-center gap-1.5">
							<span className="text-[11px] text-subtle tnum">{filesList.length}</span>
							{firstSection === "changes" && closeButton}
						</div>
					</div>
					<div className="-mx-2 space-y-0.5">
						{filesList.map((file) => {
							const cleanPath = sanitize(file.path);
							const base = basenameOf(file.path);
							const stat = formatDiffStat(file.insertions, file.deletions);
							return (
								<button
									key={file.path}
									type="button"
									onClick={() => onSelectChangedFile?.(file.path)}
									data-highlights-file={file.path}
									{...tip(cleanPath)}
									className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left text-[12px] text-muted transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
								>
									<span className="inline-flex min-w-0 items-center gap-2">
										<FileGlyph />
										<span className="truncate">{base}</span>
									</span>
									{stat && <span className="shrink-0 font-mono text-[11px] text-subtle tnum">{stat}</span>}
								</button>
							);
						})}
					</div>
				</section>
			)}
		</aside>
	);
}
