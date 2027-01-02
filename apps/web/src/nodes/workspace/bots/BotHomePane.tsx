/**
 * Bot Home: who the Bot is, what waits for the owner, what it works on and what it may use, beside its chat. It has no
 * tabs, because a tab would hide `Needs you`. What cannot be done in one line opens in `BotSettingsDrawer`.
 */
import {
	Ban,
	CalendarClock,
	CircleCheck,
	CirclePause,
	CircleStop,
	CircleX,
	Columns3,
	Copy,
	Ellipsis,
	Eye,
	type LucideIcon,
	MessageSquare,
	Pause,
	Play,
	Plus,
	Settings,
	Trash2,
	Webhook,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { Link } from "react-router";
import { AgentFace, FaceDisc } from "../../../components/AgentFace";
import { uiIcon } from "../../../components/icons";
import { Button, IconButton } from "../../../components/ui/button";
import { ConfirmDialog } from "../../../components/ui/confirm-dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu";
import { Pressable } from "../../../components/ui/pressable";
import { Disclosure, Row, Section } from "../../../components/ui/section";
import { Skeleton } from "../../../components/ui/skeleton";
import { AttentionCount, StatusDot, StatusLabel } from "../../../components/ui/status";
import { useToast } from "../../../components/ui/toast";
import { cn } from "../../../components/ui/utils";
import type {
	BotConversationSummary,
	BotItemSummary,
	BotPauseDrainStatus,
	CloudBotAutomation,
	CloudBotRecord,
	CloudBotWebhook,
	LogicalProject,
} from "../../../lib/api";
import { copyText } from "../../../lib/clipboard";
import { useNow } from "../../../lib/hooks";
import type { BotItemsFeed } from "../../../pages/workspace/useBotItems";
import { agentLabel, type NodeView } from "../../client";
import { type AttentionResolveAction, type BotRunRecord, sanitize } from "../../contract";
import { PauseStatusLine } from "../AgentCollaboration";
import { answeredFromLabel, deliveryMeta } from "../AttentionQuestion";
import { BotFace } from "./BotFace";
import { BotNeedList } from "./BotNeedRow";
import {
	askingItemNosOf,
	automationTimeLabel,
	type BotActivity,
	type BotNeedItem,
	type BotNeedsView,
	type BotSettingsTarget,
	type ControlledAgent,
	conversationGroup,
	conversationTitle,
	isWorkingConversation,
	type NeedResolvePayload,
	needTitle,
	resolveHomeConversation,
	webhookTimeLabel,
} from "./botActivity";
import { BOT_ITEM_STATUS_META, indexAgentsByLink, linkedAgentsForItem } from "./botItems";
import { useRecordedSessions } from "./recordedSessions";
import { BOT_PRESET_LABEL, BOT_TRIGGER_LABELS, errorText, formatTimeAgo, isBotPaused, resolveBotPreset, resolveProjectName } from "./types";

const RECENT_SHOWN = 3;
const CLOSED_SHOWN = 3;
const CLOCK_MS = 30_000;
const NO_ITEMS: readonly BotItemSummary[] = [];

export interface BotHomePaneProps {
	bot: CloudBotRecord;
	slotIndex: number;
	activity: BotActivity;
	needs: BotNeedsView;
	resolvedNeeds: readonly BotNeedItem[];
	onRetryNeeds?: () => unknown;
	items?: BotItemsFeed;
	askingItemNos?: ReadonlySet<number>;
	onOpenItem?: (no: number) => void;
	onNewItem?: () => void;
	onOpenBoard?: () => void;
	conversations: readonly BotConversationSummary[];
	runs: readonly BotRunRecord[];
	automations: readonly CloudBotAutomation[];
	webhooks: readonly CloudBotWebhook[];
	projects?: readonly LogicalProject[];
	projectIds: readonly string[];
	pauseStatus?: BotPauseDrainStatus | null;
	nodes?: readonly NodeView[];
	onOpenConversation: (id: string) => void;
	onOpenAgent: (nodeId: string, agentId: string) => void;
	onOpenDocument?: (docId: string) => void;
	onResolveNeed: (itemId: string, action: AttentionResolveAction, payload?: NeedResolvePayload) => Promise<void>;
	onForgetNeed?: (itemId: string) => void;
	onRunAutomation?: (automationId: string) => Promise<void>;
	onOpenSettings: (target: BotSettingsTarget) => void;
	/** A promise that fails is shown under the head. */
	onPause?: () => unknown;
	onResume?: () => unknown;
	onDelete?: () => unknown;
}

// `flex`, not the `inline-flex` of `Pressable`: a face would set the baseline of the line and add 4 px to its row.
const ROW = "flex h-7 gap-2 rounded-sm px-2 text-ui text-ink hover:bg-hover max-sm:h-11";

function RowContent({ leading, title, end, quiet = false }: { leading: ReactNode; title: string; end?: string; quiet?: boolean }) {
	return (
		<>
			<span className="grid size-6 shrink-0 place-items-center text-muted">{leading}</span>
			<span className={cn("min-w-0 flex-1 truncate", quiet && "text-muted")}>{title}</span>
			{end && <span className="shrink-0 text-meta text-subtle tnum">{end}</span>}
		</>
	);
}

type HomeRowProps = { leading: ReactNode; title: string; end?: string; quiet?: boolean; className?: string; onClick: () => void } & {
	[data: `data-${string}`]: string | undefined;
};

function HomeRow({ leading, title, end, quiet, className, onClick, ...data }: HomeRowProps) {
	return (
		<Pressable variant="row" className={cn(ROW, className)} title={title} onClick={onClick} data-home-row="" {...data}>
			<RowContent leading={leading} title={title} {...(end ? { end } : {})} {...(quiet ? { quiet } : {})} />
		</Pressable>
	);
}

function ItemRow({
	item,
	now,
	quiet = false,
	asks = false,
	onOpen,
}: {
	item: BotItemSummary;
	now: number;
	quiet?: boolean;
	asks?: boolean;
	onOpen?: ((no: number) => void) | undefined;
}) {
	const meta = BOT_ITEM_STATUS_META[item.status] ?? BOT_ITEM_STATUS_META.planned;
	const StatusIcon = meta.icon;
	const title = sanitize(item.title);
	const waitingNote = item.status === "waiting" && item.note ? sanitize(item.note) : undefined;
	const age = formatTimeAgo(item.status === "done" || item.status === "cancelled" ? (item.closedAt ?? item.updatedAt) : item.updatedAt, now);

	if (waitingNote) {
		return (
			<Pressable
				variant="row"
				className="flex min-h-7 items-start gap-2 rounded-sm px-2 py-1 text-left text-ui text-ink hover:bg-hover max-sm:min-h-11 max-sm:py-2"
				title={`${title} — ${waitingNote}`}
				onClick={() => onOpen?.(item.no)}
				data-home-row=""
				data-bot-home-item={String(item.no)}
				data-bot-home-item-status={item.status}
			>
				<span className="grid size-6 shrink-0 place-items-center text-muted">
					<StatusIcon {...uiIcon(14)} className={meta.tone} aria-hidden="true" />
					<span className="sr-only">{meta.label}</span>
				</span>
				<span className="min-w-0 flex-1">
					<span className="flex min-w-0 items-center gap-2">
						<span className="shrink-0 font-mono text-meta text-subtle tnum">#{item.no}</span>
						<span className="min-w-0 flex-1 truncate">{title}</span>
						{asks && <StatusDot tone="yellow" size="sm" label="Needs your answer" data-bot-home-item-asks={String(item.no)} />}
						{age && <span className="shrink-0 text-meta text-subtle tnum">{age}</span>}
					</span>
					<span className="mt-0.5 line-clamp-2 text-meta text-muted" data-bot-home-item-note="">
						{waitingNote}
					</span>
				</span>
			</Pressable>
		);
	}

	return (
		<Pressable
			variant="row"
			className={ROW}
			title={title}
			onClick={() => onOpen?.(item.no)}
			data-home-row=""
			data-bot-home-item={String(item.no)}
			data-bot-home-item-status={item.status}
		>
			<span className="grid size-6 shrink-0 place-items-center text-muted">
				<StatusIcon {...uiIcon(14)} className={meta.tone} aria-hidden="true" />
				<span className="sr-only">{meta.label}</span>
			</span>
			<span className="shrink-0 font-mono text-meta text-subtle tnum">#{item.no}</span>
			<span className={cn("min-w-0 flex-1 truncate", quiet && "text-muted")}>{title}</span>
			{asks && <StatusDot tone="yellow" size="sm" label="Needs your answer" data-bot-home-item-asks={String(item.no)} />}
			{age && (
				<span className="shrink-0 text-meta text-subtle tnum" data-bot-home-item-end="">
					{age}
				</span>
			)}
		</Pressable>
	);
}

interface FinishedState {
	icon: LucideIcon;
	tone: string;
	label: string;
}

const DONE: FinishedState = { icon: CircleCheck, tone: "text-green-glyph", label: "Done" };
const FAILED: FinishedState = { icon: CircleX, tone: "text-red-glyph", label: "Failed" };
const STOPPED: FinishedState = { icon: CircleStop, tone: "text-subtle", label: "Stopped" };
const PAUSED: FinishedState = { icon: CirclePause, tone: "text-subtle", label: "Paused" };

function conversationState(conv: BotConversationSummary): FinishedState {
	switch (conv.status) {
		case "error":
			return FAILED;
		case "interrupted":
			return STOPPED;
		case "paused":
			return PAUSED;
		default:
			return DONE;
	}
}

const runState = (run: BotRunRecord): FinishedState => (run.status === "failed" ? FAILED : run.status === "stopped" ? STOPPED : DONE);

function StateIcon({ state }: { state: FinishedState }) {
	const Icon = state.icon;
	return (
		<>
			<Icon {...uiIcon(14)} className={state.tone} aria-hidden="true" />
			<span className="sr-only">{state.label}</span>
		</>
	);
}

/** `runs` holds the runs of Bot v1 and, from the server of today, the conversations a second time. */
function isLegacyRun(item: BotRunRecord | BotConversationSummary): item is BotRunRecord {
	return "triggerKind" in item && typeof item.triggerKind === "string" && "startedAt" in item && typeof item.startedAt === "number";
}

function originIcon(conv: BotConversationSummary): LucideIcon {
	if (conv.logicalKey?.startsWith("hook:")) return Webhook;
	return conversationGroup(conv) === "automations" ? CalendarClock : MessageSquare;
}

const automationIcon = (auto: CloudBotAutomation): LucideIcon => (auto.triggerKind === "look_around" ? Eye : CalendarClock);

const conversationAt = (conv: BotConversationSummary): number => conv.lastTurnAt ?? conv.updatedAt ?? conv.createdAt ?? 0;

type RecentEntry = { id: string; at: number } & ({ conv: BotConversationSummary } | { run: BotRunRecord });

function recentEntries(
	bot: CloudBotRecord,
	conversations: readonly BotConversationSummary[],
	runs: readonly BotRunRecord[],
	activity: BotActivity,
): { entries: RecentEntry[]; legacyRuns: BotRunRecord[] } {
	const items: readonly (BotRunRecord | BotConversationSummary)[] = runs;
	const all = new Map<string, BotConversationSummary>();
	for (const item of items) if (!isLegacyRun(item)) all.set(item.id, item);
	for (const conv of conversations) all.set(conv.id, conv);
	const legacyRuns = items.filter(isLegacyRun).filter((run) => !all.has(run.id) && run.status !== "running" && run.status !== "queued");
	// The home chat has its row in the sidebar and never finishes, so it is not one of the things that ended.
	const elsewhere = new Set([...activity.conversations.map((conv) => conv.id), resolveHomeConversation(bot.id, conversations)?.id]);
	const entries: RecentEntry[] = [
		...[...all.values()]
			.filter((conv) => (!conv.botId || conv.botId === bot.id) && !conv.archived && !isWorkingConversation(conv) && !elsewhere.has(conv.id))
			.map((conv) => ({ id: conv.id, at: conversationAt(conv), conv })),
		...legacyRuns.map((run) => ({ id: run.id, at: run.finishedAt ?? run.startedAt, run })),
	];
	return { entries: entries.sort((a, b) => b.at - a.at), legacyRuns };
}

/** Arrows go from row to row without opening one. */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
	if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
	if (!(event.target instanceof HTMLElement) || !event.target.matches("[data-home-row]")) return;
	const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-home-row]")];
	const next = rows[rows.indexOf(event.target) + (event.key === "ArrowDown" ? 1 : -1)];
	event.preventDefault();
	next?.focus();
}

export function BotHomePane({
	bot,
	slotIndex,
	activity,
	needs,
	resolvedNeeds,
	onRetryNeeds,
	items,
	askingItemNos: askingItemNosProp,
	onOpenItem,
	onNewItem,
	onOpenBoard,
	conversations,
	runs,
	automations,
	webhooks,
	projects,
	projectIds,
	pauseStatus,
	nodes = [],
	onOpenConversation,
	onOpenAgent,
	onOpenDocument,
	onResolveNeed,
	onForgetNeed,
	onRunAutomation,
	onOpenSettings,
	onPause,
	onResume,
	onDelete,
}: BotHomePaneProps) {
	const now = useNow(true, CLOCK_MS);
	const paneRef = useRef<HTMLDivElement>(null);
	const [allRecentOf, setAllRecentOf] = useState<string | null>(null);
	const [allClosedOf, setAllClosedOf] = useState<string | null>(null);
	const showAllRecent = allRecentOf === bot.id;
	const showAllClosed = allClosedOf === bot.id;
	const { entries: recent, legacyRuns } = recentEntries(bot, conversations, runs, activity);
	const recorded = useRecordedSessions(legacyRuns);

	const openItems = items?.items ?? NO_ITEMS;
	const closedItems = items?.closed ?? NO_ITEMS;
	const closedTotal = items ? Math.max(items.closedCount, closedItems.length) : 0;
	const inProgressItems = openItems.filter((item) => item.status === "in_progress");
	const waitingItems = openItems.filter((item) => item.status === "waiting");
	const plannedItems = openItems.filter((item) => item.status === "planned");
	const askingItemNos = askingItemNosProp ?? askingItemNosOf(needs.items);

	const agentsByLink = indexAgentsByLink(activity.agents);
	const claimedAgentKeys = new Set<string>();
	const linkedByItemNo = new Map<number, ControlledAgent[]>();
	for (const item of inProgressItems) {
		const linked = linkedAgentsForItem(item, agentsByLink);
		if (linked.length > 0) {
			linkedByItemNo.set(item.no, linked);
			for (const entry of linked) claimedAgentKeys.add(entry.key);
		}
	}
	const unlinkedAgents = activity.agents.filter((entry) => !claimedAgentKeys.has(entry.key));
	const inProgress = inProgressItems.length + unlinkedAgents.length + activity.conversations.length;

	const hasAnyItems = Boolean(items && (openItems.length > 0 || closedItems.length > 0 || items.closedCount > 0));
	const itemsInitialLoading = Boolean(items && items.loading && !items.loaded && !hasAnyItems && items.error === null);
	const showRecent = recent.length > 0 && !hasAnyItems && !itemsInitialLoading;
	const shownClosed = showAllClosed ? closedItems : closedItems.slice(0, CLOSED_SHOWN);
	const shownRecent = showAllRecent ? recent : recent.slice(0, RECENT_SHOWN);

	return (
		<div
			ref={paneRef}
			tabIndex={-1}
			onKeyDown={moveBetweenRows}
			className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4 outline-none"
			data-bot-home={bot.id}
			data-face-ground="page"
		>
			<HomeHead
				key={bot.id}
				bot={bot}
				slotIndex={slotIndex}
				activity={activity}
				pauseStatus={pauseStatus}
				nodes={nodes}
				onOpenSettings={onOpenSettings}
				onPause={onPause}
				onResume={onResume}
				onDelete={onDelete}
			/>

			<NeedsGroup
				needs={needs}
				resolvedNeeds={resolvedNeeds}
				automations={automations}
				canRun={!isBotPaused(bot)}
				now={now}
				onRetry={onRetryNeeds}
				onResolveNeed={onResolveNeed}
				onForgetNeed={onForgetNeed}
				onRunAutomation={onRunAutomation}
				onOpenConversation={onOpenConversation}
				onOpenDocument={onOpenDocument}
				onOpenAgent={onOpenAgent}
				nodes={nodes}
				onAllDecided={() => paneRef.current?.focus()}
			/>

			{items?.error && (
				<div className="flex items-center justify-between gap-2 text-meta text-muted" role="alert" data-bot-home-items-error="">
					<span className="min-w-0 truncate" title={items.error}>
						Could not load items
					</span>
					<Button type="button" variant="ghost" size="xs" onClick={() => void items.refresh()} data-bot-home-items-retry="">
						Retry
					</Button>
				</div>
			)}

			{itemsInitialLoading && (
				<div className="space-y-1.5 py-1" aria-busy="true" aria-label="Loading items" data-bot-home-items-loading="">
					<Skeleton className="h-7 w-full rounded-sm" />
					<Skeleton className="h-7 w-full rounded-sm" />
					<Skeleton className="h-7 w-4/5 rounded-sm" />
				</div>
			)}

			<Section
				density="compact"
				title="In progress"
				{...(inProgress > 0 ? { count: inProgress } : {})}
				{...(onOpenBoard || onNewItem
					? {
							actions: (
								<>
									{onOpenBoard && (
										<IconButton type="button" label="Board" tooltip size="icon-xs" onClick={onOpenBoard} data-bot-home-open-board="">
											<Columns3 {...uiIcon(14)} />
										</IconButton>
									)}
									{onNewItem && (
										<IconButton type="button" label="New item" tooltip size="icon-xs" onClick={onNewItem} data-bot-home-new-item="">
											<Plus {...uiIcon(14)} />
										</IconButton>
									)}
								</>
							),
						}
					: {})}
				data-bot-home-progress=""
			>
				{inProgress > 0 && (
					<div className="-mx-2">
						{inProgressItems.map((item) => {
							const linked = linkedByItemNo.get(item.no);
							return (
								<div key={item.no} data-bot-home-item-group={String(item.no)}>
									<ItemRow item={item} now={now} asks={askingItemNos.has(item.no)} onOpen={onOpenItem} />
									{linked?.map((entry) => (
										<HomeRow
											key={entry.key}
											className="pl-8"
											leading={<AgentFace agent={entry.agent} node={entry.nodeId} dim={24} offline={!entry.online} />}
											title={agentLabel(entry.agent)}
											end={formatTimeAgo(entry.at, now)}
											onClick={() => onOpenAgent(entry.nodeId, entry.agent.agentId)}
											data-bot-home-agent={entry.agent.agentId}
											data-bot-home-linked-agent={entry.agent.agentId}
											data-bot-home-linked-to={String(item.no)}
										/>
									))}
								</div>
							);
						})}
						{unlinkedAgents.map((entry) => (
							<HomeRow
								key={entry.key}
								leading={<AgentFace agent={entry.agent} node={entry.nodeId} dim={24} offline={!entry.online} />}
								title={agentLabel(entry.agent)}
								end={formatTimeAgo(entry.at, now)}
								onClick={() => onOpenAgent(entry.nodeId, entry.agent.agentId)}
								data-bot-home-agent={entry.agent.agentId}
							/>
						))}
						{activity.conversations.map((conv) => {
							const Icon = originIcon(conv);
							return (
								<HomeRow
									key={conv.id}
									leading={
										<FaceDisc dim={24} ring="think">
											<span className="agent-face-art">
												<Icon {...uiIcon(14)} />
											</span>
										</FaceDisc>
									}
									title={sanitize(conversationTitle(conv))}
									end={formatTimeAgo(conversationAt(conv) || undefined, now)}
									onClick={() => onOpenConversation(conv.id)}
									data-bot-home-conversation={conv.id}
								/>
							);
						})}
					</div>
				)}
			</Section>

			{waitingItems.length > 0 && (
				<Section density="compact" title="Waiting" count={waitingItems.length} data-bot-home-waiting="">
					<div className="-mx-2">
						{waitingItems.map((item) => (
							<ItemRow key={item.no} item={item} now={now} asks={askingItemNos.has(item.no)} onOpen={onOpenItem} />
						))}
					</div>
				</Section>
			)}

			{plannedItems.length > 0 && (
				<div data-bot-home-planned="">
					<Disclosure
						key={bot.id}
						label={
							<span className="inline-flex items-center gap-1.5">
								<span>Planned</span>
								<span className="font-normal text-subtle tnum">{plannedItems.length}</span>
							</span>
						}
						labelClassName="h-7 w-full text-meta font-medium text-subtle max-sm:h-11"
						panelClassName="mt-0 pl-0"
						triggerAttrs={{ "data-bot-home-planned-toggle": "" }}
					>
						<div className="-mx-2">
							{plannedItems.map((item) => (
								<ItemRow key={item.no} item={item} now={now} asks={askingItemNos.has(item.no)} onOpen={onOpenItem} />
							))}
						</div>
					</Disclosure>
				</div>
			)}

			{closedItems.length > 0 && (
				<Section density="compact" title="Closed" count={closedTotal} data-bot-home-closed="">
					<div className="-mx-2">
						{shownClosed.map((item) => (
							<ItemRow key={item.no} item={item} now={now} quiet onOpen={onOpenItem} />
						))}
						{closedItems.length > CLOSED_SHOWN && (
							<Pressable
								variant="row"
								className={cn(ROW, "pl-10 text-meta text-subtle")}
								aria-expanded={showAllClosed}
								onClick={() => setAllClosedOf(showAllClosed ? null : bot.id)}
								data-home-row=""
								data-bot-home-closed-more=""
							>
								{showAllClosed ? "Fewer" : `${closedItems.length - CLOSED_SHOWN} more`}
							</Pressable>
						)}
					</div>
				</Section>
			)}

			{showRecent && (
				<Section density="compact" title="Recent" data-bot-home-recent="">
					<div className="-mx-2">
						{shownRecent.map((entry) =>
							"conv" in entry ? (
								<HomeRow
									key={entry.id}
									leading={<StateIcon state={conversationState(entry.conv)} />}
									title={sanitize(conversationTitle(entry.conv))}
									end={formatTimeAgo(entry.at || undefined, now)}
									quiet
									onClick={() => onOpenConversation(entry.id)}
									data-bot-home-conversation={entry.id}
								/>
							) : (
								<LegacyRunRow
									key={entry.id}
									run={entry.run}
									automations={automations}
									age={formatTimeAgo(entry.at, now)}
									recorded={recorded}
								/>
							),
						)}
						{recent.length > RECENT_SHOWN && (
							<Pressable
								variant="row"
								className={cn(ROW, "pl-10 text-meta text-subtle")}
								aria-expanded={showAllRecent}
								onClick={() => setAllRecentOf(showAllRecent ? null : bot.id)}
								data-home-row=""
								data-bot-home-more=""
							>
								{showAllRecent ? "Fewer" : `${recent.length - RECENT_SHOWN} more`}
							</Pressable>
						)}
					</div>
				</Section>
			)}

			<Section
				density="compact"
				title="Projects"
				actions={
					<IconButton
						type="button"
						label="Add project"
						size="icon-xs"
						onClick={() => onOpenSettings({ panel: "identity", section: "projects" })}
						data-bot-home-add-project=""
					>
						<Plus {...uiIcon(14)} />
					</IconButton>
				}
				data-bot-home-projects=""
			>
				<div className="-mx-2">
					{projectIds.map((projectId) => {
						const name = sanitize(resolveProjectName(projects, projectId));
						return (
							<HomeRow
								key={projectId}
								leading={
									<span
										className="grid size-5 place-items-center rounded-xs bg-soft-hover text-meta leading-none font-semibold text-ink"
										aria-hidden="true"
									>
										{[...name][0]?.toUpperCase()}
									</span>
								}
								title={name}
								onClick={() => onOpenSettings({ panel: "identity", section: "projects" })}
								data-bot-home-project={projectId}
							/>
						);
					})}
				</div>
			</Section>

			<Section
				density="compact"
				title="Automations"
				actions={
					<IconButton
						type="button"
						label="Add automation"
						size="icon-xs"
						onClick={() => onOpenSettings({ panel: "automations", create: true })}
						data-bot-home-add-automation=""
					>
						<Plus {...uiIcon(14)} />
					</IconButton>
				}
				data-bot-home-automations=""
			>
				<div className="-mx-2">
					{automations.map((auto) => {
						const Icon = automationIcon(auto);
						return (
							<HomeRow
								key={auto.id}
								leading={<Icon {...uiIcon(14)} aria-hidden="true" />}
								title={sanitize(auto.name)}
								end={automationTimeLabel(auto, now)}
								onClick={() => onOpenSettings({ panel: "automations", automationId: auto.id })}
								data-bot-home-automation={auto.id}
							/>
						);
					})}
					{webhooks.map((hook) => (
						<HomeRow
							key={hook.id}
							leading={<Webhook {...uiIcon(14)} aria-hidden="true" />}
							title={sanitize(hook.name)}
							end={webhookTimeLabel(hook)}
							onClick={() => onOpenSettings({ panel: "automations", webhookId: hook.id })}
							data-bot-home-webhook={hook.id}
						/>
					))}
				</div>
			</Section>
		</div>
	);
}

function HomeHead({
	bot,
	slotIndex,
	activity,
	pauseStatus,
	nodes,
	onOpenSettings,
	onPause,
	onResume,
	onDelete,
}: Pick<BotHomePaneProps, "bot" | "slotIndex" | "activity" | "onOpenSettings"> & {
	pauseStatus: BotPauseDrainStatus | null | undefined;
	nodes: readonly NodeView[];
	onPause: (() => unknown) | undefined;
	onResume: (() => unknown) | undefined;
	onDelete: (() => unknown) | undefined;
}) {
	const toast = useToast();
	const [error, setError] = useState<string | null>(null);
	const [switching, setSwitching] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const name = sanitize(bot.name);
	const handle = `@${bot.slug}`;
	const toggle = bot.paused ? onResume : bot.enabled ? onPause : undefined;

	const switchPause = async (action: () => unknown) => {
		setError(null);
		setSwitching(true);
		try {
			await action();
		} catch (failure) {
			setError(errorText(failure));
		} finally {
			setSwitching(false);
		}
	};

	const copyHandle = async () => {
		toast.show((await copyText(handle)) ? `Copied ${handle}` : `Could not copy ${handle}`);
	};

	const deleteBot = async () => {
		if (!onDelete) return;
		setError(null);
		setDeleting(true);
		try {
			await onDelete();
		} catch (failure) {
			setError(errorText(failure));
		} finally {
			setDeleting(false);
			setConfirmDelete(false);
		}
	};

	return (
		<header data-bot-home-head="">
			<div className="flex items-center">
				<BotFace
					botId={bot.id}
					name={bot.name}
					slotIndex={slotIndex}
					state={activity.face}
					workingAgentCount={activity.workingAgentCount}
					dim={42}
				/>
				<div className="ml-3 min-w-0 flex-1">
					<h2 className="truncate text-section font-semibold text-ink" title={name}>
						{name}
					</h2>
					<p className="flex min-w-0 items-center gap-1.5 text-meta text-muted">
						<span className="min-w-0 truncate font-mono" title={handle}>
							{handle}
						</span>
						<span aria-hidden="true" className="text-subtle">
							·
						</span>
						<span className="shrink-0">{BOT_PRESET_LABEL[resolveBotPreset(bot)]}</span>
					</p>
				</div>
				<IconButton
					type="button"
					label="Bot settings"
					tooltip
					className="max-sm:size-11"
					onClick={() => onOpenSettings({ panel: "identity" })}
					data-bot-home-settings=""
				>
					<Settings {...uiIcon()} />
				</IconButton>
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<IconButton type="button" label={`Actions for ${name}`} className="max-sm:size-11" data-bot-home-menu="">
								<Ellipsis {...uiIcon()} />
							</IconButton>
						}
					/>
					<DropdownMenuContent align="end">
						{toggle && (
							<DropdownMenuItem disabled={switching} onClick={() => void switchPause(toggle)} data-bot-home-pause="">
								<DropdownMenuIcon>{bot.paused ? <Play {...uiIcon(14)} /> : <Pause {...uiIcon(14)} />}</DropdownMenuIcon>
								{bot.paused ? "Resume" : "Pause"}
							</DropdownMenuItem>
						)}
						<DropdownMenuItem onClick={() => void copyHandle()} data-bot-home-copy="">
							<DropdownMenuIcon>
								<Copy {...uiIcon(14)} />
							</DropdownMenuIcon>
							Copy {handle}
						</DropdownMenuItem>
						{onDelete && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuItem variant="destructive" onClick={() => setConfirmDelete(true)} data-bot-home-delete="">
									<DropdownMenuIcon>
										<Trash2 {...uiIcon(14)} />
									</DropdownMenuIcon>
									Delete bot
								</DropdownMenuItem>
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			{bot.description && <p className="mt-2.5 text-meta text-muted [overflow-wrap:anywhere]">{sanitize(bot.description)}</p>}
			{!bot.enabled && (
				<div className="mt-1 flex items-center justify-between gap-2" data-bot-home-disabled="">
					<StatusLabel tone="neutral" icon={<Ban {...uiIcon(14)} aria-hidden="true" />}>
						Disabled
					</StatusLabel>
					<Button type="button" variant="ghost" size="xs" onClick={() => onOpenSettings({ panel: "identity" })}>
						Open settings
					</Button>
				</div>
			)}
			{pauseStatus?.status === "pause_committed" && (
				<PauseStatusLine
					pauseStatus={pauseStatus}
					{...(typeof bot.botEpoch === "number" ? { currentBotEpoch: bot.botEpoch } : {})}
					nodes={nodes.map((node) => ({ id: node.info.id, name: node.info.name }))}
				/>
			)}
			{error && (
				<p role="alert" className="mt-1 text-meta text-red [overflow-wrap:anywhere]" data-bot-home-error="">
					{error}
				</p>
			)}
			{confirmDelete && (
				<ConfirmDialog
					title={`Delete ${name}?`}
					confirmLabel={deleting ? "Deleting…" : "Delete bot"}
					locked={deleting}
					label="confirm-delete-bot"
					onCancel={() => setConfirmDelete(false)}
					onConfirm={() => void deleteBot()}
				>
					This deletes the bot with its schedules, signed webhooks, delivery logs and everything that waits for you here. This cannot be
					undone.
				</ConfirmDialog>
			)}
		</header>
	);
}

function NeedsGroup({
	needs,
	resolvedNeeds,
	automations,
	canRun,
	now,
	onRetry,
	onResolveNeed,
	onForgetNeed,
	onRunAutomation,
	onOpenConversation,
	onOpenDocument,
	onOpenAgent,
	nodes,
	onAllDecided,
}: Pick<BotHomePaneProps, "needs" | "resolvedNeeds" | "automations" | "onResolveNeed" | "onForgetNeed" | "onOpenConversation" | "onOpenAgent" | "nodes"> & {
	canRun: boolean;
	now: number;
	onRetry: (() => unknown) | undefined;
	onRunAutomation: ((automationId: string) => Promise<void>) | undefined;
	onOpenDocument: ((docId: string) => void) | undefined;
	onAllDecided: () => void;
}) {
	const missing = !needs.complete && needs.count > needs.items.length;
	// A list that could not be read is not an empty one, so an error keeps the group also at zero.
	const waits = needs.count > 0 || needs.items.length > 0 || needs.error !== null;
	if (!waits && resolvedNeeds.length === 0) return null;

	const retry = onRetry && (
		<Button type="button" variant="ghost" size="xs" onClick={() => void onRetry()} data-bot-needs-retry="">
			Retry
		</Button>
	);
	return (
		<Section
			density="compact"
			{...(waits ? { title: "Needs you", count: <AttentionCount count={needs.count} label={`${needs.count} waiting for you`} /> } : {})}
			data-bot-home-needs=""
		>
			{waits && (
				<div className="-mx-2">
					<BotNeedList
						items={needs.items}
						automations={automations}
						canRun={canRun}
						now={now}
						onResolveNeed={onResolveNeed}
						onForgetNeed={onForgetNeed}
						onRunAutomation={onRunAutomation}
						onOpenConversation={onOpenConversation}
						onOpenDocument={onOpenDocument}
						onOpenAgent={onOpenAgent}
						nodes={nodes}
						onAllDecided={onAllDecided}
					/>
				</div>
			)}
			{waits && needs.error !== null ? (
				<div className="flex items-start justify-between gap-2 text-meta text-muted" data-bot-needs-status="error">
					<span className="min-w-0 py-1 [overflow-wrap:anywhere]">Could not load what waits: {sanitize(needs.error)}</span>
					{retry}
				</div>
			) : waits && needs.loading ? (
				<p role="status" className="py-1 text-meta text-subtle" data-bot-needs-status="loading">
					Loading what waits…
				</p>
			) : missing ? (
				<div className="flex items-start justify-between gap-2 text-meta text-muted" data-bot-needs-status="incomplete">
					<span className="py-1 tnum">
						{needs.items.length} of {needs.count} shown
					</span>
					{retry}
				</div>
			) : null}
			{resolvedNeeds.length > 0 && (
				<Disclosure label="View resolved" labelClassName="h-7 text-meta text-subtle max-sm:h-11" panelClassName="pl-0">
					<ul data-bot-needs-resolved="">
						{resolvedNeeds.map((need) => {
							const rowTitle = sanitize(needTitle(need, automations));
							const isQuestionNeed = need.kind === "bot_question" || need.kind === "agent_question";
							const isAnsweredQuestion = isQuestionNeed && need.state === "resolved";
							const place = isAnsweredQuestion
								? need.answers && need.answers.length > 0
									? answeredFromLabel(need.answeredFrom)
									: answeredFromLabel(need.answeredFrom ?? "chat")
								: null;
							const delivery = isAnsweredQuestion ? deliveryMeta(need.delivery) : null;
							const agentInfo = need.kind === "agent_question" ? need.agent : undefined;
							const agentDisplayName = agentInfo ? sanitize(agentInfo.name).trim() || sanitize(agentInfo.agentId).trim() : "";
							const resolvedAgentKnown = Boolean(
								agentInfo?.nodeId &&
									agentInfo?.agentId &&
									(!nodes ||
										nodes.length === 0 ||
										nodes.some(
											(n) =>
												n.info.id === agentInfo.nodeId &&
												(n.agents ?? []).some((a) => a.agentId === agentInfo.agentId && !a.archived),
										)),
							);
							const resolvedSummary =
								need.answers && need.answers.length > 0
									? need.answers.map((entry) => sanitize(entry)).join(" · ")
									: !isQuestionNeed && need.resolution
										? sanitize(need.resolution)
										: "";
							const rawQuestions = isQuestionNeed
								? need.questions && need.questions.length > 0
									? need.questions.map((q) => sanitize(q.question).trim()).filter(Boolean)
									: [sanitize(need.body).trim() || sanitize(need.title).trim()].filter(Boolean)
								: [];
							const normalizeLine = (s: string) => s.replace(/\s+/g, " ").trim();
							const showQuestionPairs =
								isQuestionNeed &&
								rawQuestions.length > 0 &&
								(Boolean(need.item) ||
									rawQuestions.length > 1 ||
									normalizeLine(rawQuestions[0] ?? "") !== normalizeLine(rowTitle));
							const questionPairs = showQuestionPairs
								? rawQuestions.map((prompt, idx) => ({
										prompt: idx === 0 && normalizeLine(prompt) === normalizeLine(rowTitle) ? "" : prompt,
										answer: need.answers?.[idx] ? sanitize(need.answers[idx]).trim() : "",
									}))
								: [];
							return (
								<li key={need.itemId}>
									<Row
										density="compact"
										title={<span className="text-muted">{rowTitle}</span>}
										description={
											agentDisplayName || place ? (
												<span className="inline-flex flex-wrap items-center gap-1.5">
													{agentDisplayName &&
														(resolvedAgentKnown && agentInfo ? (
															<Pressable
																type="button"
																variant="unstyled"
																onClick={() => onOpenAgent(agentInfo.nodeId, agentInfo.agentId)}
																className="text-meta font-medium text-blue hover:underline"
																data-bot-need-resolved-agent={`${agentInfo.nodeId}/${agentInfo.agentId}`}
															>
																{agentDisplayName}
															</Pressable>
														) : (
															<span
																className="text-meta font-medium text-muted"
																data-bot-need-resolved-agent={agentInfo ? `${agentInfo.nodeId}/${agentInfo.agentId}` : ""}
															>
																{agentDisplayName}
															</span>
														))}
													{place ? (
														<span data-bot-need-resolved-place={need.itemId}>{place}</span>
													) : (
														<span>{need.state.charAt(0).toUpperCase() + need.state.slice(1)}</span>
													)}
													{delivery && (
														<StatusLabel tone={delivery.tone} data-bot-need-resolved-delivery={need.delivery}>
															{delivery.text}
														</StatusLabel>
													)}
												</span>
											) : (
												need.state.charAt(0).toUpperCase() + need.state.slice(1)
											)
										}
										right={formatTimeAgo(need.resolvedAt ?? need.createdAt, now)}
									/>
									{questionPairs.length > 0 ? (
										<div className="space-y-1 pb-1.5" data-bot-need-resolved-qa={need.itemId}>
											{questionPairs.map((pair, idx) => (
												<div key={idx} className="space-y-0.5">
													{pair.prompt && (
														<p className="whitespace-pre-wrap text-meta text-muted [overflow-wrap:anywhere]">{pair.prompt}</p>
													)}
													{pair.answer && (
														<p className="whitespace-pre-wrap text-meta text-subtle [overflow-wrap:anywhere]">{pair.answer}</p>
													)}
												</div>
											))}
										</div>
									) : resolvedSummary ? (
										<p className="pb-1 text-meta text-subtle [overflow-wrap:anywhere]">{resolvedSummary}</p>
									) : null}
									{isQuestionNeed && need.unused?.answers && need.unused.answers.length > 0 && (
										<p className="pb-1 text-meta text-subtle [overflow-wrap:anywhere]" data-bot-need-resolved-unused={need.itemId}>
											{need.unused.from === "bot" ? "Bot's answer was not used: " : "Your answer was not used: "}
											{need.unused.answers.map((entry) => sanitize(entry)).join(" · ")}
										</p>
									)}
								</li>
							);
						})}
					</ul>
				</Disclosure>
			)}
		</Section>
	);
}

function LegacyRunRow({
	run,
	automations,
	age,
	recorded,
}: {
	run: BotRunRecord;
	automations: readonly CloudBotAutomation[];
	age: string;
	recorded: ReadonlySet<string>;
}) {
	const automation = run.automationId ? automations.find((auto) => auto.id === run.automationId) : undefined;
	const title = sanitize(automation?.name ?? BOT_TRIGGER_LABELS[run.triggerKind] ?? run.triggerKind);
	const hint = run.error ? `${title}: ${sanitize(run.error)}` : title;
	const content = <RowContent leading={<StateIcon state={runState(run)} />} title={title} end={age} quiet />;
	const sessionId = run.sessionId && recorded.has(run.sessionId) ? run.sessionId : undefined;
	return (
		<div data-bot-run-row={run.id} data-bot-run-status={run.status}>
			{sessionId ? (
				<Link
					to={`/s/${encodeURIComponent(sessionId)}`}
					title={hint}
					className={cn(
						"flex min-w-0 items-center outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph",
						ROW,
					)}
					data-home-row=""
					data-bot-run-session={sessionId}
				>
					{content}
				</Link>
			) : (
				<div className={cn("flex min-w-0 items-center", ROW, "hover:bg-transparent")} title={hint}>
					{content}
				</div>
			)}
		</div>
	);
}
