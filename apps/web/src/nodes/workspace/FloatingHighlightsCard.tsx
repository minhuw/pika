/**
 * Whisper-light floating Highlights card for `agent-mode` (`docs/specs/DESIGN.workspace.v2.md` §3.1).
 *
 * Replaces the bottom `AgentLivePanels` strip with a calm 224 px surface displaying only non-empty
 * sections (`Overview`, `Subagents`, `Tasks`, `Changes`) in neutral grayscale with quiet title-case headings.
 */

import { cx } from "../../components/ui";
import { sanitize, type AgentRunState, type AgentStopTaskResult, type StopTaskTarget } from "../contract";
import { tip } from "../chrome/Tooltips";
import type { HarnessContextUsage } from "./ComposerDock";
import { parseCouncils, parseHerderRuns, parseSubagentTree, type DescendantSelection } from "./descendants";
import { useHudTelemetry } from "./hud/HudTelemetryContext";
import { fmtRelativeTime, type AgentChatroomSummary } from "./hud/types";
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
	/** Active relay chatrooms rendered above Subagents and Changes. */
	chatrooms?: readonly AgentChatroomSummary[];
	onSelectChatroom?: (room: string) => void;
	subagentsTelemetry?: Record<string, unknown>;
	herderRuns?: Readonly<Record<string, Record<string, unknown>>>;
	councils?: Readonly<Record<string, Record<string, unknown>>>;
	processes?: readonly Record<string, unknown>[];
	changedFiles?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void;
	/** Opens the read-only DescendantInspector for any clicked Subagent, Herder run/step, or Council/advisor. */
	onSelectDescendant?: (selection: DescendantSelection) => void;
	/** Typed Stop control dispatched from run/deliberation headers. */
	onStopTask?: (target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	connected?: boolean;
	className?: string;
}

function strOf(obj: Record<string, unknown>, ...keys: string[]): string {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) return sanitize(value.trim());
	}
	return "";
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

function StopMiniGlyph() {
	return (
		<svg width={9} height={9} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
			<rect x="2.5" y="2.5" width="7" height="7" rx="1.2" />
		</svg>
	);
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
	chatrooms: propChatrooms,
	onSelectChatroom: propOnSelectChatroom,
	subagentsTelemetry,
	herderRuns,
	councils,
	processes,
	changedFiles,
	onSelectChangedFile,
	onSelectDescendant,
	onStopTask,
	connected = true,
	className,
}: FloatingHighlightsCardProps) {
	const hudCtx = useHudTelemetry();
	if (!open) return null;

	const cleanModeLabel = modeLabel?.trim() ? sanitize(modeLabel.trim()) : "";
	const cleanRunState = runState?.trim() ? sanitize(runState.trim()) : "";
	const hasOverview = Boolean(cleanModeLabel || cleanRunState || contextUsage);

	const chatroomsList = propChatrooms ?? hudCtx?.chatrooms ?? hudCtx?.telemetry?.chatrooms ?? [];
	const onSelectChatroom = propOnSelectChatroom ?? hudCtx?.onSelectChatroom;
	const hasChatrooms = chatroomsList.length > 0;

	const parsedSubagents = parseSubagentTree(subagentsTelemetry);
	const hasSubagents = parsedSubagents.nodes.length > 0 || (parsedSubagents.summaryCount ?? 0) > 0;
	const subagentCount = parsedSubagents.nodes.length > 0 ? parsedSubagents.nodes.length : (parsedSubagents.summaryCount ?? 0);

	const parsedHerderRuns = parseHerderRuns(herderRuns);
	const parsedCouncils = parseCouncils(councils);
	const hasCouncils = parsedCouncils.length > 0;

	const processList = processes ?? [];
	const taskCount = parsedHerderRuns.length + processList.length;
	const hasTasks = taskCount > 0;

	const filesList = changedFiles ?? [];
	const hasChanges = filesList.length > 0;

	if (!hasOverview && !hasChatrooms && !hasSubagents && !hasCouncils && !hasTasks && !hasChanges) return null;

	const firstSection = hasOverview
		? "overview"
		: hasChatrooms
			? "chatrooms"
			: hasSubagents
				? "subagents"
				: hasCouncils
					? "councils"
					: hasTasks
						? "tasks"
						: "changes";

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
				"w-[224px] space-y-4 rounded-[6px] border border-menu-line bg-float p-4 text-[12px] text-ink shadow-[var(--ws-float-shadow,var(--shadow-float))] select-none",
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

			{hasChatrooms && (
				<section className="space-y-1.5" data-highlights-section="chatrooms">
					<div className="flex items-center justify-between gap-2 pb-0.5">
						<h3 className="text-[12px] font-medium text-subtle">Chatrooms</h3>
						<div className="flex items-center gap-1.5">
							<span className="font-mono text-[11px] text-blue tnum">{chatroomsList.length} active</span>
							{firstSection === "chatrooms" && closeButton}
						</div>
					</div>
					<div className="space-y-1">
						{chatroomsList.map((room) => {
							const cleanRoom = sanitize(room.room.replace(/^#/, ""));
							const cleanSender = room.lastSender ? sanitize(room.lastSender.replace(/^@/, "")) : "";
							const cleanPreview = room.lastPreview ? sanitize(room.lastPreview) : "";
							const hasRichDetails = room.unread > 0 || Boolean(cleanPreview);
							const relTime = fmtRelativeTime(room.lastAt);
							if (hasRichDetails) {
								return (
									<button
										key={room.room}
										type="button"
										onClick={() => onSelectChatroom?.(room.room)}
										data-highlights-chatroom={room.room}
										className="block w-full rounded-[5px] border border-line bg-soft p-2 text-left transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
									>
										<div className="flex items-center justify-between gap-1.5">
											<span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] font-medium text-ink">
												<span className="relative flex size-1.5 shrink-0" aria-hidden="true">
													{room.unread > 0 && (
														<span className="hud-sonar-ring absolute inline-flex size-full rounded-full bg-blue-glyph" />
													)}
													<span className="relative inline-flex size-1.5 rounded-full bg-blue-glyph" />
												</span>
												<span className="truncate">#{cleanRoom}</span>
											</span>
											{room.unread > 0 && (
												<span
													data-chatroom-unread={room.unread}
													className="shrink-0 rounded-[3px] bg-blue-soft px-1.5 py-px font-mono text-[10px] font-semibold text-blue tnum"
												>
													{room.unread} new
												</span>
											)}
										</div>
										{cleanPreview && (
											<p className="mt-1 truncate text-[11px] text-muted" data-chatroom-preview="">
												{cleanSender && <span className="font-mono text-ink">@{cleanSender}</span>}
												{cleanSender ? ": " : ""}
												{cleanPreview}
											</p>
										)}
										<div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-subtle tnum">
											<span>
												{room.peerCount} {room.peerCount === 1 ? "agent" : "agents"}
												{room.isRep ? ", rep: you" : ""}
											</span>
											{relTime && <span>{relTime}</span>}
										</div>
									</button>
								);
							}
							return (
								<button
									key={room.room}
									type="button"
									onClick={() => onSelectChatroom?.(room.room)}
									data-highlights-chatroom={room.room}
									className="flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-left text-[11.5px] text-muted transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
								>
									<span className="truncate font-mono">#{cleanRoom}</span>
									<span className="shrink-0 text-[10.5px] text-subtle tnum">
										{room.peerCount} {room.peerCount === 1 ? "peer" : "peers"}
									</span>
								</button>
							);
						})}
					</div>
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
						<ul className="-mx-2 space-y-0.5">
							{parsedSubagents.nodes.map((node) => (
								<li key={node.subagentId} data-highlights-subagent={node.subagentId} data-subagent-depth={node.depth}>
									<button
										type="button"
										onClick={() => onSelectDescendant?.({ kind: "subagent", node })}
										style={node.depth > 0 ? { paddingLeft: 8 + Math.min(node.depth, 4) * 10 } : undefined}
										className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left text-[12px] transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
									>
										<span className="inline-flex min-w-0 items-center gap-1.5 text-ink">
											<span className={cx("size-[5px] shrink-0 rounded-full", statusDotTone(node.status))} aria-hidden="true" />
											<span className="truncate">{node.label}</span>
										</span>
										<span className={cx("shrink-0 text-[11px]", statusTextTone(node.status))}>{node.status}</span>
									</button>
								</li>
							))}
						</ul>
					) : (
						<div className="flex items-center justify-between gap-2 text-[12px]">
							<span className="text-muted">Active</span>
							<span className="text-ink tnum">{subagentCount}</span>
						</div>
					)}
				</section>
			)}

			{hasCouncils && (
				<section className="space-y-1.5" data-highlights-section="councils">
					<div className="flex items-center justify-between gap-2 pb-0.5">
						<h3 className="text-[12px] font-medium text-subtle">Council</h3>
						<div className="flex items-center gap-1.5">
							<span className="text-[11px] text-subtle tnum">{parsedCouncils.length}</span>
							{firstSection === "councils" && closeButton}
						</div>
					</div>
					<ul className="-mx-2 space-y-1.5">
						{parsedCouncils.map((council) => (
							<li key={council.councilId} className="space-y-0.5" data-highlights-council={council.councilId}>
								<div className="flex items-center gap-1">
									<button
										type="button"
										onClick={() => onSelectDescendant?.({ kind: "council", council })}
										className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left text-[12px] transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
									>
										<span className="inline-flex min-w-0 items-center gap-1.5 text-ink">
											<span className={cx("size-[5px] shrink-0 rounded-full", statusDotTone(council.status))} aria-hidden="true" />
											<span className="truncate font-medium">{council.title}</span>
										</span>
										<span className={cx("shrink-0 text-[11px]", statusTextTone(council.status))}>{council.status}</span>
									</button>
									{council.running && onStopTask && (
										<button
											type="button"
											disabled={!connected}
											onClick={() => void onStopTask({ kind: "council", councilId: council.councilId })}
											aria-label={`Stop council ${council.title}`}
											data-highlights-stop-council={council.councilId}
											data-stop-task="council"
											{...tip("Stop Council deliberation")}
											className="flex size-5 shrink-0 items-center justify-center rounded-[5px] text-subtle hover:bg-red/10 hover:text-red disabled:opacity-45"
										>
											<StopMiniGlyph />
										</button>
									)}
								</div>
								{council.advisors.length > 0 && (
									<ul className="space-y-0.5 pl-3">
										{council.advisors.map((advisor) => (
											<li key={advisor.advisorId} data-highlights-council-advisor={advisor.advisorId}>
												<button
													type="button"
													onClick={() => onSelectDescendant?.({ kind: "council_advisor", council, advisor })}
													className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-0.5 text-left text-[11.5px] text-muted transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink"
												>
													<span className="inline-flex min-w-0 items-center gap-1.5">
														<span className={cx("size-[4px] shrink-0 rounded-full", statusDotTone(advisor.status))} aria-hidden="true" />
														<span className="truncate">{advisor.label}</span>
													</span>
													<span className={cx("shrink-0 text-[10.5px]", statusTextTone(advisor.status))}>{advisor.status}</span>
												</button>
											</li>
										))}
									</ul>
								)}
							</li>
						))}
					</ul>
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
					<ul className="-mx-2 space-y-1">
						{parsedHerderRuns.map((run) => {
							const trailing =
								run.completedSteps !== undefined && run.totalSteps !== undefined
									? `${run.completedSteps}/${run.totalSteps}`
									: run.status;
							return (
								<li key={run.runId} className="space-y-0.5" data-highlights-herder={run.runId}>
									<div className="flex items-center gap-1">
										<button
											type="button"
											onClick={() => onSelectDescendant?.({ kind: "herder_run", run })}
											className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left text-[12px] transition-colors duration-[120ms] outline-none hover:bg-[var(--ws-hover,var(--color-hover))] focus-visible:outline-2 focus-visible:outline-accent"
										>
											<span className="inline-flex min-w-0 items-center gap-1.5 text-ink">
												<span className={cx("size-[5px] shrink-0 rounded-full", statusDotTone(run.status))} aria-hidden="true" />
												<span className="truncate">{run.title}</span>
											</span>
											<span className={cx("shrink-0 font-mono text-[11px] tnum", statusTextTone(run.status))}>{trailing}</span>
										</button>
										{run.running && onStopTask && (
											<button
												type="button"
												disabled={!connected}
												onClick={() =>
													void onStopTask(
														run.launchActive
															? { kind: "herder_launch", runId: run.runId }
															: { kind: "herder_run", runId: run.runId },
													)
												}
												aria-label={run.launchActive ? `Stop Herder launch ${run.title}` : `Abort Herder run ${run.title}`}
												data-highlights-stop-herder={run.runId}
												data-stop-task={run.launchActive ? "herder_launch" : "herder_run"}
												{...tip(run.launchActive ? "Stop Herder Launch" : "Abort Herder Run")}
												className="flex size-5 shrink-0 items-center justify-center rounded-[5px] text-subtle hover:bg-red/10 hover:text-red disabled:opacity-45"
											>
												<StopMiniGlyph />
											</button>
										)}
									</div>
									{run.steps.length > 0 && (
										<ul className="space-y-0.5 pl-3">
											{run.steps.map((step) => (
												<li key={step.stepId} data-highlights-herder-step={step.stepId}>
													<button
														type="button"
														onClick={() => onSelectDescendant?.({ kind: "herder_step", run, step })}
														className="flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-0.5 text-left text-[11.5px] text-muted transition-colors duration-[120ms] hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink"
													>
														<span className="inline-flex min-w-0 items-center gap-1.5">
															<span className={cx("size-[4px] shrink-0 rounded-full", statusDotTone(step.status))} aria-hidden="true" />
															<span className="truncate">{step.label}</span>
														</span>
														<span className={cx("shrink-0 text-[10.5px]", statusTextTone(step.status))}>{step.status}</span>
													</button>
												</li>
											))}
										</ul>
									)}
								</li>
							);
						})}
						{processList.map((proc, index) => {
							const id = strOf(proc, "id", "name") || `proc-${index}`;
							const label = strOf(proc, "name", "command", "label") || id;
							const status = strOf(proc, "status", "state") || "running";
							return (
								<li key={id} className="flex items-center justify-between gap-2 px-2 py-0.5 text-[12px]" data-highlights-process={id}>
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
