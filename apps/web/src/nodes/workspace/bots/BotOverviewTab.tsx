import { Check, ExternalLink, GitBranch, Square, X } from "lucide-react";
import { useMemo, useState } from "react";
import { UI_ICON_STROKE } from "../../../components/icons";
import { cx } from "../../../components/ui";
import { Button } from "../../../components/ui-shadcn/button";
import type { NodeView } from "../../client";
import {
	type BotNeedRecord,
	type BotNeedResolutionStatus,
	type BotRecord,
	type BotRunRecord,
	sanitize,
} from "../../contract";
import {
	BOT_NEED_KIND_LABELS,
	BOT_PERMISSION_LABEL,
	BOT_RUN_STATUS_LABELS,
	BOT_TRIGGER_LABELS,
	errorText,
	formatTimeAgo,
	formatRunDuration,
	isSafeHttpUrl,
	needKindBadgeClass,
	resolveNodeName,
	runStatusDotClass,
	runStatusTextClass,
} from "./types";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

export interface BotOverviewTabProps {
	bot: BotRecord;
	nodes: readonly NodeView[];
	runs: readonly BotRunRecord[];
	needs: readonly BotNeedRecord[];
	hostCanRpc: boolean;
	onResolveNeed: (needId: string, status: BotNeedResolutionStatus, resolution?: string) => Promise<void>;
	onStopRun?: (runId: string) => Promise<void>;
}

export function BotOverviewTab({ bot, nodes, runs, needs, hostCanRpc, onResolveNeed, onStopRun }: BotOverviewTabProps) {
	const [showResolved, setShowResolved] = useState(false);
	const [busyNeedIds, setBusyNeedIds] = useState<ReadonlySet<string>>(() => new Set());
	const [busyRunIds, setBusyRunIds] = useState<ReadonlySet<string>>(() => new Set());
	const [noteByNeed, setNoteByNeed] = useState<Record<string, string>>({});
	const [expandedNoteId, setExpandedNoteId] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);

	const now = Date.now();
	const openNeeds = useMemo(() => needs.filter((item) => item.status === "open"), [needs]);
	const closedNeeds = useMemo(() => needs.filter((item) => item.status !== "open"), [needs]);
	const visibleNeeds = showResolved ? needs : openNeeds;

	const handleResolve = async (needId: string, status: BotNeedResolutionStatus) => {
		setActionError(null);
		setBusyNeedIds((prev) => new Set(prev).add(needId));
		try {
			const note = noteByNeed[needId]?.trim();
			await onResolveNeed(needId, status, note || undefined);
			if (expandedNoteId === needId) setExpandedNoteId(null);
		} catch (failure) {
			setActionError(errorText(failure));
		} finally {
			setBusyNeedIds((prev) => {
				const next = new Set(prev);
				next.delete(needId);
				return next;
			});
		}
	};

	const handleStop = async (runId: string) => {
		if (!onStopRun) return;
		setActionError(null);
		setBusyRunIds((prev) => new Set(prev).add(runId));
		try {
			await onStopRun(runId);
		} catch (failure) {
			setActionError(errorText(failure));
		} finally {
			setBusyRunIds((prev) => {
				const next = new Set(prev);
				next.delete(runId);
				return next;
			});
		}
	};

	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5" data-bot-overview-tab="">
			<div className="mx-auto max-w-[820px] space-y-6">
				{actionError && (
					<div
						role="alert"
						className="flex items-center justify-between gap-2 rounded-[6px] bg-red-soft px-3 py-2 text-[12px] text-red"
					>
						<span>{actionError}</span>
						<button type="button" onClick={() => setActionError(null)} className="text-[12px] underline">
							Dismiss
						</button>
					</div>
				)}

				{bot.previousHostNodeId && bot.hostMovedAt && (
					<div
						className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line pb-3 text-[12px] text-muted"
						data-bot-move-notice=""
					>
						<span>
							Moved from <strong className="font-medium text-ink">{resolveNodeName(nodes, bot.previousHostNodeId)}</strong> to{" "}
							<strong className="font-medium text-ink">{resolveNodeName(nodes, bot.hostNodeId)}</strong>
						</span>
						<span className="text-subtle tnum">{formatTimeAgo(bot.hostMovedAt, now)}</span>
						<span className="text-subtle">· Local checkouts from earlier machines do not carry over.</span>
					</div>
				)}

				{/* Needs you queue */}
				<section aria-label="Needs you" data-bot-needs-section="">
					<div className="flex items-center justify-between gap-2 pb-2.5">
						<div className="flex items-center gap-2">
							<h2 className="text-[14px] font-semibold tracking-[-0.01em] text-ink">Needs you</h2>
							{openNeeds.length > 0 && (
								<span
									className="inline-flex h-5 items-center rounded-[4px] bg-yellow-soft px-1.5 text-[11px] font-medium text-yellow tnum"
									data-bot-open-needs-count={openNeeds.length}
								>
									{openNeeds.length}
								</span>
							)}
						</div>
						{closedNeeds.length > 0 && (
							<button
								type="button"
								onClick={() => setShowResolved((cur) => !cur)}
								className="rounded-[6px] px-2 py-1 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
								data-bot-toggle-resolved-needs=""
							>
								{showResolved ? "Hide resolved" : `Show resolved (${closedNeeds.length})`}
							</button>
						)}
					</div>

					{visibleNeeds.length === 0 ? (
						<p className="border-t border-line py-4 text-[13px] text-subtle" data-bot-needs-empty="">
							All clear — nothing needs your attention.
						</p>
					) : (
						<ul className="divide-y divide-line border-t border-line">
							{visibleNeeds.map((need) => {
								const isOpen = need.status === "open";
								const isBusy = busyNeedIds.has(need.id);
								const meta = need.metadata ?? {};
								const rawBranch = typeof meta.workerBranch === "string" ? meta.workerBranch : typeof meta.branch === "string" ? meta.branch : "";
								const branch = rawBranch.trim() ? sanitize(rawBranch.trim()) : undefined;
								const url = isSafeHttpUrl(meta.url) ? meta.url.trim() : undefined;
								return (
									<li key={need.id} className="py-3" data-bot-need-row={need.id} data-bot-need-status={need.status}>
										<div className="flex items-start justify-between gap-3">
											<div className="min-w-0 flex-1 space-y-1">
												<div className="flex flex-wrap items-center gap-1.5">
													<span
														className={cx(
															"inline-flex h-5 items-center rounded-[4px] px-1.5 text-[11px] font-medium",
															needKindBadgeClass(need.kind),
														)}
													>
														{BOT_NEED_KIND_LABELS[need.kind]}
													</span>
													<span className={cx("text-[13px] font-medium", isOpen ? "text-ink" : "text-muted line-through")}>
														{sanitize(need.title)}
													</span>
													<span className="text-[11px] text-subtle tnum">{formatTimeAgo(need.createdAt, now)}</span>
													{!isOpen && (
														<span className="rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] text-subtle capitalize">{need.status}</span>
													)}
												</div>

												{need.body && <p className="text-[13px] leading-[1.5] whitespace-pre-wrap text-muted">{sanitize(need.body)}</p>}

												{(branch || url || need.hostNodeId) && (
													<div className="flex flex-wrap items-center gap-2 pt-0.5 text-[12px] text-subtle">
														{branch && (
															<span className="inline-flex items-center gap-1 rounded-[4px] bg-code px-1.5 py-0.5 font-mono text-[11px] text-ink">
																<GitBranch size={11} {...ICON} />
																<span>{branch}</span>
															</span>
														)}
														{url && (
															<a
																href={url}
																target="_blank"
																rel="noopener noreferrer"
																className="inline-flex items-center gap-1 text-[12px] text-muted underline decoration-line-strong hover:text-ink"
															>
																<span>Open link</span>
																<ExternalLink size={11} {...ICON} />
															</a>
														)}
														{need.hostNodeId && <span>{resolveNodeName(nodes, need.hostNodeId)}</span>}
													</div>
												)}

												{!isOpen && need.resolution && (
													<p className="pt-0.5 text-[12px] text-subtle">Note: {sanitize(need.resolution)}</p>
												)}

												{isOpen && expandedNoteId === need.id && (
													<div className="pt-1.5">
														<input
															type="text"
															value={noteByNeed[need.id] ?? ""}
															onChange={(event) => setNoteByNeed((prev) => ({ ...prev, [need.id]: event.target.value }))}
															placeholder="Optional resolution note…"
															className="h-7 w-full max-w-[380px] rounded-[6px] border border-line-strong bg-raised px-2.5 text-[12px] text-ink outline-none placeholder:text-subtle focus:border-accent"
															data-bot-need-note={need.id}
														/>
													</div>
												)}
											</div>

											{isOpen && (
												<div className="flex shrink-0 items-center gap-1">
													<Button
														type="button"
														variant="ghost"
														size="sm"
														disabled={isBusy}
														onClick={() => setExpandedNoteId((cur) => (cur === need.id ? null : need.id))}
														className="text-subtle"
													>
														Note
													</Button>
													<Button
														type="button"
														variant="outline"
														size="sm"
														disabled={isBusy}
														onClick={() => void handleResolve(need.id, "resolved")}
														data-bot-need-resolve={need.id}
													>
														<Check size={12} {...ICON} />
														<span>Resolve</span>
													</Button>
													<Button
														type="button"
														variant="ghost"
														size="sm"
														disabled={isBusy}
														onClick={() => void handleResolve(need.id, "dismissed")}
														data-bot-need-dismiss={need.id}
													>
														<X size={12} {...ICON} />
														<span>Dismiss</span>
													</Button>
												</div>
											)}
										</div>
									</li>
								);
							})}
						</ul>
					)}
				</section>

				{/* Recent runs */}
				<section aria-label="Recent runs" data-bot-runs-section="">
					<div className="flex items-center justify-between gap-2 pb-2.5">
						<h2 className="text-[14px] font-semibold tracking-[-0.01em] text-ink">Recent runs</h2>
						{runs.length > 0 && <span className="text-[12px] text-subtle tnum">{runs.length}</span>}
					</div>

					{runs.length === 0 ? (
						<p className="border-t border-line py-4 text-[13px] text-subtle" data-bot-runs-empty="">
							No runs recorded yet. Trigger an automation or start a direct chat to see run history here.
						</p>
					) : (
						<ul className="divide-y divide-line border-t border-line">
							{runs.map((run) => {
								const active = run.status === "running" || run.status === "queued";
								const duration = formatRunDuration(run.startedAt, run.finishedAt);
								const stopping = busyRunIds.has(run.id);
								return (
									<li key={run.id} className="py-2.5" data-bot-run-row={run.id} data-bot-run-status={run.status}>
										<div className="flex items-start justify-between gap-3">
											<div className="min-w-0 flex-1 space-y-1">
												<div className="flex flex-wrap items-center gap-2 text-[12px]">
													<span className={cx("size-2 shrink-0 rounded-full", runStatusDotClass(run.status))} aria-hidden="true" />
													<span className={cx("font-medium", runStatusTextClass(run.status))}>{BOT_RUN_STATUS_LABELS[run.status]}</span>
													<span className="rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] text-muted">
														{BOT_TRIGGER_LABELS[run.triggerKind] ?? run.triggerKind}
													</span>
													<span className="text-muted">{resolveNodeName(nodes, run.hostNodeId)}</span>
													<span className="text-subtle tnum">{formatTimeAgo(run.startedAt, now)}</span>
													{duration && <span className="text-subtle tnum">{duration}</span>}
													{run.permissionMode !== bot.permissionMode && (
														<span className="rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] text-subtle">
															{BOT_PERMISSION_LABEL[run.permissionMode]}
														</span>
													)}
													{run.workerBranch && (
														<span className="inline-flex items-center gap-1 rounded-[4px] bg-code px-1.5 py-0.5 font-mono text-[11px] text-ink">
															<GitBranch size={11} {...ICON} />
															<span>{sanitize(run.workerBranch)}</span>
														</span>
													)}
												</div>

												{run.summary && <p className="text-[13px] leading-[1.45] text-ink">{sanitize(run.summary)}</p>}
												{run.error && <p className="text-[12px] leading-[1.45] text-red">{sanitize(run.error)}</p>}
											</div>

											{active && onStopRun && (
												<Button
													type="button"
													variant="outline"
													size="sm"
													disabled={!hostCanRpc || stopping}
													onClick={() => void handleStop(run.id)}
													data-bot-run-stop={run.id}
												>
													<Square size={10} fill="currentColor" stroke="none" aria-hidden="true" />
													<span>{stopping ? "Stopping…" : "Stop"}</span>
												</Button>
											)}
										</div>
									</li>
								);
							})}
						</ul>
					)}
				</section>
			</div>
		</div>
	);
}
