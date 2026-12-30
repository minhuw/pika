import { Check, ExternalLink, GitBranch, MessageSquare, Play, Shield, Square, X } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { PlainInput } from "../../../components/PlainField";
import { uiIcon } from "../../../components/icons";
import { cx } from "../../../components/ui";
import { Button } from "../../../components/ui-shadcn/button";
import type {
	BotConversationSummary,
	BotPauseDrainStatus,
	CloudBotAutomation,
	CloudBotRecord,
	LogicalProject,
} from "../../../lib/api";
import type { NodeView } from "../../client";
import {
	type BotNeedFailure,
	type BotNeedRecord,
	type BotNeedResolutionStatus,
	type BotRunRecord,
	type BotRunTriggerKind,
	botNeedFailure,
	isBotRunSummaryCut,
	sanitize,
} from "../../contract";
import { PauseStatusLine } from "../AgentCollaboration";
import { useRecordedSessions } from "./recordedSessions";
import {
	BOT_NEED_FAILURE_LABELS,
	BOT_PERMISSION_LABEL,
	BOT_PRESET_LABEL,
	BOT_RUN_STATUS_LABELS,
	BOT_TRIGGER_LABELS,
	errorText,
	formatRunDuration,
	formatTimeAgo,
	isBotPaused,
	isSafeHttpUrl,
	needFailureBadgeClass,
	needKindBadgeClass,
	needKindLabel,
	resolveBotPreset,
	resolveNodeName,
	resolveProjectName,
	runStatusDotClass,
	runStatusTextClass,
} from "./types";

/** The session of a run on its own page. */
function SessionLink({ id, className }: { id: string; className?: string }) {
	return (
		<Link to={`/s/${encodeURIComponent(id)}`} className={cx("text-muted underline decoration-line-strong hover:text-ink", className)} data-bot-run-session={id}>
			Open session
		</Link>
	);
}

function convStatusDotClass(status: string | undefined): string {
	switch (status) {
		case "running":
		case "queued":
			return "bg-blue-glyph running-dot";
		case "error":
			return "bg-red-glyph";
		case "paused":
		case "interrupted":
			return "bg-yellow-glyph";
		default:
			return "bg-green-glyph";
	}
}

function convStatusLabel(status: string | undefined): string {
	switch (status) {
		case "running":
			return "Running";
		case "queued":
			return "Queued";
		case "paused":
			return "Paused";
		case "interrupted":
			return "Interrupted";
		case "error":
			return "Error";
		default:
			return "Idle";
	}
}

function isLegacyBotRun(item: BotRunRecord | BotConversationSummary): item is BotRunRecord {
	const rec = item as Partial<BotRunRecord>;
	return typeof rec.triggerKind === "string" && typeof rec.startedAt === "number";
}

export interface BotOverviewTabProps {
	bot: CloudBotRecord;
	nodes?: readonly NodeView[];
	projects?: readonly LogicalProject[];
	grantedProjectIds?: readonly string[];
	pauseStatus?: BotPauseDrainStatus | null;
	conversations?: readonly BotConversationSummary[];
	runs?: readonly BotRunRecord[];
	needs: readonly BotNeedRecord[];
	automations?: readonly CloudBotAutomation[];
	/** Retained optional for legacy callers; Cloud Bots operate without a host node. */
	hostCanRpc?: boolean;
	onOpenConversation?: (convId: string) => void;
	onOpenChat?: () => void;
	onTriggerRun?: (input: { automationId?: string; triggerKind?: BotRunTriggerKind; webhookAgain?: { needId: string; deliveryId: string } }) => Promise<void>;
	onResolveNeed: (needId: string, status: BotNeedResolutionStatus, resolution?: string) => Promise<void>;
	onStopRun?: (runId: string) => Promise<void>;
}

export function BotOverviewTab({
	bot,
	nodes = [],
	projects,
	grantedProjectIds,
	pauseStatus,
	conversations = [],
	runs = [],
	needs,
	automations = [],
	onOpenConversation,
	onOpenChat,
	onTriggerRun,
	onResolveNeed,
	onStopRun,
}: BotOverviewTabProps) {
	const [showResolved, setShowResolved] = useState(false);
	const [busyNeedIds, setBusyNeedIds] = useState<ReadonlySet<string>>(() => new Set());
	const [busyRunIds, setBusyRunIds] = useState<ReadonlySet<string>>(() => new Set());
	const [noteByNeed, setNoteByNeed] = useState<Record<string, string>>({});
	const [expandedNoteId, setExpandedNoteId] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);

	const { cloudConversations, legacyRuns } = useMemo(() => {
		const convMap = new Map<string, BotConversationSummary>();
		for (const conv of conversations) {
			if (conv?.id) convMap.set(conv.id, conv);
		}
		const legacy: BotRunRecord[] = [];
		for (const item of runs) {
			if (!item) continue;
			if (isLegacyBotRun(item)) {
				if (!convMap.has(item.id)) legacy.push(item);
			} else {
				const asConv = item as unknown as BotConversationSummary;
				if (asConv.id && !convMap.has(asConv.id)) convMap.set(asConv.id, asConv);
			}
		}
		const sortedConvs = [...convMap.values()].sort(
			(a, b) => (b.lastTurnAt ?? b.updatedAt ?? b.createdAt ?? 0) - (a.lastTurnAt ?? a.updatedAt ?? a.createdAt ?? 0),
		);
		return { cloudConversations: sortedConvs, legacyRuns: legacy };
	}, [conversations, runs]);

	const recorded = useRecordedSessions(legacyRuns);
	const nodeNames = useMemo(() => nodes.map((n) => ({ id: n.info.id, name: n.info.name })), [nodes]);

	const now = Date.now();
	const openNeeds = useMemo(() => needs.filter((item) => item.status === "open"), [needs]);
	const closedNeeds = useMemo(() => needs.filter((item) => item.status !== "open"), [needs]);
	const visibleNeeds = showResolved ? needs : openNeeds;

	const preset = resolveBotPreset(bot);
	const paused = isBotPaused(bot);
	const effectiveProjectIds = grantedProjectIds ?? bot.projectIds ?? [];
	const currentBotEpoch = typeof bot.botEpoch === "number" ? bot.botEpoch : undefined;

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

	const eventToRunAgain = (failure: BotNeedFailure) => {
		if (paused) return undefined;
		return failure.deliveries?.find((item) => item.expiresAt > now);
	};

	const handleRunAgain = async (needId: string, failure: BotNeedFailure) => {
		if (!onTriggerRun) return;
		const event = failure.triggerKind === "webhook" ? eventToRunAgain(failure) : undefined;
		if (failure.triggerKind === "webhook" && !event) return;
		setActionError(null);
		setBusyNeedIds((prev) => new Set(prev).add(needId));
		try {
			if (failure.triggerKind === "webhook") await onTriggerRun({ webhookAgain: { needId, deliveryId: event!.id } });
			else await onTriggerRun({ triggerKind: failure.triggerKind, ...(failure.automationId ? { automationId: failure.automationId } : {}) });
		} catch (error) {
			setActionError(errorText(error));
		} finally {
			setBusyNeedIds((prev) => {
				const next = new Set(prev);
				next.delete(needId);
				return next;
			});
		}
	};

	const handleStop = async (runOrConvId: string) => {
		if (!onStopRun) return;
		setActionError(null);
		setBusyRunIds((prev) => new Set(prev).add(runOrConvId));
		try {
			await onStopRun(runOrConvId);
		} catch (failure) {
			setActionError(errorText(failure));
		} finally {
			setBusyRunIds((prev) => {
				const next = new Set(prev);
				next.delete(runOrConvId);
				return next;
			});
		}
	};

	return (
		<div className="min-h-0 flex-1 overflow-y-auto scroll-stable px-6 py-5" data-bot-overview-tab="">
			<div className="mx-auto max-w-[820px] space-y-6">
				{actionError && (
					<div role="alert" className="flex items-center justify-between gap-2 rounded-sm bg-red-soft px-3 py-2 text-meta text-red">
						<span>{actionError}</span>
						<button type="button" onClick={() => setActionError(null)} className="text-ui underline">
							Dismiss
						</button>
					</div>
				)}

				{/* Cloud Bot status summary */}
				<section aria-label="Bot status" className="space-y-2 border-b border-line pb-4" data-bot-status-summary="">
					<div className="flex flex-wrap items-center gap-2 text-meta">
						<span
							className={cx(
								"inline-flex h-5 items-center gap-1.5 rounded-xs px-1.5 text-meta font-medium",
								paused ? "bg-yellow-soft text-yellow" : "bg-green-soft text-green",
							)}
							data-bot-overview-status=""
						>
							<span className={cx("size-1.5 rounded-full", paused ? "bg-yellow-glyph" : "bg-green-glyph")} aria-hidden="true" />
							<span>{paused ? "Paused" : "Active"}</span>
						</span>
						<span
							className="inline-flex h-5 items-center gap-1 rounded-xs bg-soft px-1.5 text-meta font-medium text-muted"
							data-bot-overview-preset=""
						>
							<Shield {...uiIcon(14)} />
							<span>{BOT_PRESET_LABEL[preset]}</span>
						</span>
						<span className="font-mono text-meta text-subtle">@{sanitize(bot.slug)}</span>
						<span className="text-meta text-subtle tnum" data-bot-overview-epoch="">
							Epoch {currentBotEpoch ?? 1}
						</span>
						<span className="text-meta text-subtle tnum" data-bot-overview-projects-count="">
							{effectiveProjectIds.length} {effectiveProjectIds.length === 1 ? "project" : "projects"}
						</span>
						{onOpenChat && (
							<Button type="button" variant="outline" size="sm" className="ml-auto" onClick={onOpenChat} data-bot-overview-open-chat="">
								<MessageSquare {...uiIcon(14)} />
								<span>Open chat</span>
							</Button>
						)}
					</div>
					{bot.description && <p className="text-talk text-muted">{sanitize(bot.description)}</p>}
					{effectiveProjectIds.length > 0 && (
						<div className="flex flex-wrap items-center gap-1.5" data-bot-overview-projects="">
							{effectiveProjectIds.map((projectId) => (
								<span key={projectId} className="inline-flex h-5 items-center rounded-xs bg-soft px-1.5 text-meta text-muted">
									{sanitize(resolveProjectName(projects, projectId))}
								</span>
							))}
						</div>
					)}
					<PauseStatusLine
						pauseStatus={pauseStatus ?? null}
						{...(currentBotEpoch !== undefined ? { currentBotEpoch } : {})}
						{...(nodeNames.length > 0 ? { nodes: nodeNames } : {})}
					/>
				</section>

				{/* Needs you queue */}
				<section aria-label="Needs you" data-bot-needs-section="">
					<div className="flex items-center justify-between gap-2 pb-2.5">
						<div className="flex items-center gap-2">
							<h2 className="text-ui font-semibold text-ink">Needs you</h2>
							{openNeeds.length > 0 && (
								<span
									className="inline-flex h-5 items-center rounded-xs bg-yellow-soft px-1.5 text-meta font-medium text-yellow tnum"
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
								className="rounded-sm px-2 py-1 text-ui text-muted transition-colors hover:bg-hover hover:text-ink"
								data-bot-toggle-resolved-needs=""
							>
								{showResolved ? "Hide resolved" : `Show resolved (${closedNeeds.length})`}
							</button>
						)}
					</div>

					{visibleNeeds.length === 0 ? (
						<p className="border-t border-line py-4 text-talk text-subtle" data-bot-needs-empty="">
							All clear — nothing needs your attention.
						</p>
					) : (
						<ul className="divide-y divide-line border-t border-line">
							{visibleNeeds.map((need) => {
								const isOpen = need.status === "open";
								const isBusy = busyNeedIds.has(need.id);
								const failure = botNeedFailure(need);
								const isWebhook = failure?.triggerKind === "webhook";
								const canRunAgain =
									failure &&
									onTriggerRun &&
									!paused &&
									(!failure.automationId || automations.some((auto) => auto.id === failure.automationId && (auto.enabled || !isWebhook))) &&
									(!isWebhook || eventToRunAgain(failure));
								const runningAgain =
									failure &&
									legacyRuns.some(
										(run) =>
											(run.status === "running" || run.status === "queued") &&
											(isWebhook
												? run.id === failure.againRunId
												: failure.automationId
													? run.automationId === failure.automationId
													: run.triggerKind === failure.triggerKind),
									);
								const meta = need.metadata ?? {};
								const rawBranch = typeof meta.workerBranch === "string" ? meta.workerBranch : typeof meta.branch === "string" ? meta.branch : "";
								const branch = rawBranch.trim() ? sanitize(rawBranch.trim()) : undefined;
								const url = isSafeHttpUrl(meta.url) ? meta.url.trim() : undefined;
								const v2Need = need as unknown as {
									kind?: string;
									targetSummary?: string | null;
									toolName?: string | null;
									convId?: string | null;
								};
								const needKind = String(v2Need.kind ?? need.kind ?? "");
								const isHostApproval = needKind === "host_approval";
								const isBotQuestion = needKind === "bot_question";
								const isMemoryProposal = needKind === "bot_memory_proposal";
								const isAckOnlyKind = needKind === "bot_paused" || needKind === "bot_failure" || needKind === "node_offline";
								const targetSummary = typeof v2Need.targetSummary === "string" && v2Need.targetSummary.trim() ? sanitize(v2Need.targetSummary.trim()) : undefined;
								const toolName = typeof v2Need.toolName === "string" && v2Need.toolName.trim() ? sanitize(v2Need.toolName.trim()) : undefined;
								const convId = typeof v2Need.convId === "string" && v2Need.convId.trim() ? v2Need.convId.trim() : undefined;
								const titleText = sanitize(need.title || targetSummary || toolName || needKindLabel(needKind));
								return (
									<li key={need.id} className="py-3" data-bot-need-row={need.id} data-bot-need-status={need.status} data-bot-need-kind={needKind}>
										<div className="flex items-start justify-between gap-3">
											<div className="min-w-0 flex-1 space-y-1">
												<div className="flex flex-wrap items-center gap-1.5">
													<span
														className={cx(
															"inline-flex h-5 items-center rounded-xs px-1.5 text-meta font-medium",
															failure ? needFailureBadgeClass(failure.kind) : needKindBadgeClass(needKind),
														)}
														data-bot-need-badge={need.id}
													>
														{failure ? BOT_NEED_FAILURE_LABELS[failure.kind] : needKindLabel(needKind)}
													</span>
													<span className={cx("text-ui font-medium", isOpen ? "text-ink" : "text-muted line-through")}>
														{titleText}
													</span>
													<span className="text-meta text-subtle tnum">{formatTimeAgo(failure?.lastAt ?? need.createdAt, now)}</span>
													{!isOpen && (
														<span className="rounded-xs bg-soft px-1.5 py-0.5 text-meta text-subtle capitalize">{need.status}</span>
													)}
												</div>

												{need.body && <p className="text-talk whitespace-pre-wrap text-muted">{sanitize(need.body)}</p>}

												{(branch || url || need.hostNodeId || toolName || (targetSummary && targetSummary !== titleText) || (convId && onOpenConversation)) && (
													<div className="flex flex-wrap items-center gap-2 pt-0.5 text-meta text-subtle">
														{toolName && (
															<span className="inline-flex items-center rounded-xs bg-code px-1.5 py-0.5 font-mono text-meta text-ink">
																{toolName}
															</span>
														)}
														{targetSummary && targetSummary !== titleText && (
															<span className="truncate font-mono text-meta text-muted">{targetSummary}</span>
														)}
														{branch && (
															<span className="inline-flex items-center gap-1 rounded-xs bg-code px-1.5 py-0.5 font-mono text-meta text-ink">
																<GitBranch {...uiIcon(14)} />
																<span>{branch}</span>
															</span>
														)}
														{url && (
															<a
																href={url}
																target="_blank"
																rel="noopener noreferrer"
																className="inline-flex items-center gap-1 text-ui text-muted underline decoration-line-strong hover:text-ink"
															>
																<span>Open link</span>
																<ExternalLink {...uiIcon(14)} />
															</a>
														)}
														{convId && onOpenConversation && (
															<button
																type="button"
																onClick={() => onOpenConversation(convId)}
																className="text-ui text-blue hover:underline"
																data-bot-need-open-conv={need.id}
															>
																Open conversation
															</button>
														)}
														{need.hostNodeId && <span>{resolveNodeName(nodes, need.hostNodeId)}</span>}
													</div>
												)}

												{!isOpen && need.resolution && (
													<p className="pt-0.5 text-talk text-subtle">Note: {sanitize(need.resolution)}</p>
												)}

												{isOpen && (isBotQuestion || expandedNoteId === need.id) && (
													<div className="pt-1.5">
														<PlainInput
															type="text"
															value={noteByNeed[need.id] ?? ""}
															onChange={(event) => setNoteByNeed((prev) => ({ ...prev, [need.id]: event.target.value }))}
															placeholder={isBotQuestion ? "Type your answer…" : "Optional resolution note…"}
															className="h-7 w-full max-w-[380px] rounded-sm border border-line-strong bg-raised px-2.5 text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph"
															data-bot-need-note={need.id}
														/>
													</div>
												)}
											</div>

											{isOpen && (
												<div className="flex shrink-0 items-center gap-1">
													{failure ? (
														canRunAgain && (
															<Button
																type="button"
																variant="outline"
																size="sm"
																disabled={isBusy || runningAgain}
																onClick={() => void handleRunAgain(need.id, failure)}
																data-bot-need-run-again={need.id}
															>
																<Play {...uiIcon(14)} />
																<span>{runningAgain ? "Running…" : "Run again"}</span>
															</Button>
														)
													) : isHostApproval ? (
														<Button
															type="button"
															variant="outline"
															size="sm"
															disabled={isBusy}
															onClick={() => void handleResolve(need.id, "resolved")}
															data-bot-need-resolve={need.id}
														>
															<Check {...uiIcon(14)} />
															<span>Approve</span>
														</Button>
													) : isBotQuestion ? (
														<Button
															type="button"
															variant="outline"
															size="sm"
															disabled={isBusy || !(noteByNeed[need.id] ?? "").trim()}
															onClick={() => void handleResolve(need.id, "resolved")}
															data-bot-need-resolve={need.id}
														>
															<Check {...uiIcon(14)} />
															<span>Send answer</span>
														</Button>
													) : isMemoryProposal ? (
														<Button
															type="button"
															variant="outline"
															size="sm"
															disabled={isBusy}
															onClick={() => void handleResolve(need.id, "resolved")}
															data-bot-need-resolve={need.id}
														>
															<Check {...uiIcon(14)} />
															<span>Accept memory</span>
														</Button>
													) : !isAckOnlyKind ? (
														<>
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
																<Check {...uiIcon(14)} />
																<span>Resolve</span>
															</Button>
														</>
													) : null}
													<Button
														type="button"
														variant="ghost"
														size="sm"
														disabled={isBusy}
														onClick={() => void handleResolve(need.id, "dismissed")}
														data-bot-need-dismiss={need.id}
													>
														<X {...uiIcon(14)} />
														<span>{isHostApproval ? "Deny" : "Dismiss"}</span>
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

				{/* Recent Cloud Bot conversations */}
				{(cloudConversations.length > 0 || legacyRuns.length === 0) && (
					<section aria-label="Recent conversations" data-bot-conversations-section="">
						<div className="flex items-center justify-between gap-2 pb-2.5">
							<h2 className="text-ui font-semibold text-ink">Recent conversations</h2>
							{cloudConversations.length > 0 && <span className="text-meta text-subtle tnum">{cloudConversations.length}</span>}
						</div>

						{cloudConversations.length === 0 ? (
							<p className="border-t border-line py-4 text-talk text-subtle" data-bot-conversations-empty="">
								No Cloud conversations yet. Start a direct chat or trigger a schedule to see conversations here.
							</p>
						) : (
							<ul className="divide-y divide-line border-t border-line">
								{cloudConversations.map((conv) => {
									const active = conv.status === "running" || conv.status === "queued";
									const stopping = busyRunIds.has(conv.id);
									const projectLabel = resolveProjectName(projects, conv.projectId);
									const when = conv.lastTurnAt ?? conv.updatedAt ?? conv.createdAt;
									return (
										<li key={conv.id} className="py-2.5" data-bot-conv-row={conv.id} data-bot-conv-status={conv.status ?? "idle"}>
											<div className="flex items-start justify-between gap-3">
												<button
													type="button"
													onClick={() => onOpenConversation?.(conv.id)}
													disabled={!onOpenConversation}
													className="min-w-0 flex-1 space-y-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-glyph disabled:cursor-default"
													data-bot-conv-open={conv.id}
												>
													<div className="flex flex-wrap items-center gap-2 text-meta">
														<span className={cx("size-2 shrink-0 rounded-full", convStatusDotClass(conv.status))} aria-hidden="true" />
														<span className="text-ui font-medium text-blue hover:underline">
															{sanitize(conv.name?.trim() || "Direct conversation")}
														</span>
														<span className="rounded-xs bg-soft px-1.5 py-0.5 text-meta text-muted">
															{conv.ownerKind === "bot_automated" ? "Automated" : "Direct chat"}
														</span>
														<span className="text-meta text-subtle">{convStatusLabel(conv.status)}</span>
														{projectLabel && (
															<span className="rounded-xs bg-soft px-1.5 py-0.5 text-meta text-muted">
																{sanitize(projectLabel)}
															</span>
														)}
														{when && <span className="text-subtle tnum">{formatTimeAgo(when, now)}</span>}
													</div>
													{conv.lastError && <p className="text-talk text-red">{sanitize(conv.lastError)}</p>}
												</button>

												<div className="flex shrink-0 items-center gap-1.5">
													{onOpenConversation && (
														<Button
															type="button"
															variant="ghost"
															size="sm"
															onClick={() => onOpenConversation(conv.id)}
															data-bot-conv-open-btn={conv.id}
														>
															Open in Chat
														</Button>
													)}
													{active && onStopRun && (
														<Button
															type="button"
															variant="outline"
															size="sm"
															disabled={stopping}
															onClick={() => void handleStop(conv.id)}
															data-bot-conv-stop={conv.id}
														>
															<Square {...uiIcon(14)} fill="currentColor" stroke="none" className="p-0.5" />
															<span>{stopping ? "Stopping…" : "Stop"}</span>
														</Button>
													)}
												</div>
											</div>
										</li>
									);
								})}
							</ul>
						)}
					</section>
				)}

				{/* Legacy runs (rendered when historical run records exist) */}
				{legacyRuns.length > 0 && (
					<section aria-label="Recent runs" data-bot-runs-section="">
						<div className="flex items-center justify-between gap-2 pb-2.5">
							<h2 className="text-ui font-semibold text-ink">Recent runs</h2>
							<span className="text-meta text-subtle tnum">{legacyRuns.length}</span>
						</div>

						<ul className="divide-y divide-line border-t border-line">
							{legacyRuns.map((run) => {
								const active = run.status === "running" || run.status === "queued";
								const duration = formatRunDuration(run.startedAt, run.finishedAt);
								const stopping = busyRunIds.has(run.id);
								const sessionId = run.sessionId && recorded.has(run.sessionId) ? run.sessionId : undefined;
								return (
									<li key={run.id} className="py-2.5" data-bot-run-row={run.id} data-bot-run-status={run.status}>
										<div className="flex items-start justify-between gap-3">
											<div className="min-w-0 flex-1 space-y-1">
												<div className="flex flex-wrap items-center gap-2 text-meta">
													<span className={cx("size-2 shrink-0 rounded-full", runStatusDotClass(run.status))} aria-hidden="true" />
													<span className={cx("font-medium", runStatusTextClass(run.status))}>{BOT_RUN_STATUS_LABELS[run.status]}</span>
													<span className="rounded-xs bg-soft px-1.5 py-0.5 text-meta text-muted">
														{BOT_TRIGGER_LABELS[run.triggerKind] ?? run.triggerKind}
													</span>
													<span className="text-muted">{resolveNodeName(nodes, run.hostNodeId)}</span>
													<span className="text-subtle tnum">{formatTimeAgo(run.startedAt, now)}</span>
													{duration && <span className="text-subtle tnum">{duration}</span>}
													{run.permissionMode && bot.permissionMode && run.permissionMode !== bot.permissionMode && (
														<span className="rounded-xs bg-soft px-1.5 py-0.5 text-meta text-subtle">
															{BOT_PERMISSION_LABEL[run.permissionMode]}
														</span>
													)}
													{run.workerBranch && (
														<span className="inline-flex items-center gap-1 rounded-xs bg-code px-1.5 py-0.5 font-mono text-meta text-ink">
															<GitBranch {...uiIcon(14)} />
															<span>{sanitize(run.workerBranch)}</span>
														</span>
													)}
												</div>

												{run.summary && <p className="text-talk text-ink">{sanitize(run.summary)}</p>}
												{isBotRunSummaryCut(run) && (
													<p className="text-talk text-muted" data-bot-run-cut="">
														Cut here, the answer is longer. {sessionId && <SessionLink id={sessionId} />}
													</p>
												)}
												{run.error && <p className="text-talk text-red">{sanitize(run.error)}</p>}
											</div>

											{sessionId && <SessionLink id={sessionId} className="shrink-0 text-ui leading-6" />}

											{active && onStopRun && (
												<Button
													type="button"
													variant="outline"
													size="sm"
													disabled={stopping}
													onClick={() => void handleStop(run.id)}
													data-bot-run-stop={run.id}
												>
													<Square {...uiIcon(14)} fill="currentColor" stroke="none" className="p-0.5" />
													<span>{stopping ? "Stopping…" : "Stop"}</span>
												</Button>
											)}
										</div>
									</li>
								);
							})}
						</ul>
					</section>
				)}
			</div>
		</div>
	);
}
