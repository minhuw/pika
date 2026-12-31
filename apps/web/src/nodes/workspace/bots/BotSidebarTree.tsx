/**
 * The Bots of the sidebar. A Bot is a header of two lines: who it is, and what it does now. Under it stand its chat and
 * its running work, for the Bot that is open and for those that the owner unfolded. All icons share one axis, all words
 * another. Bots keep the order of the server and never move by activity.
 */
import { CalendarClock, ChevronRight, type LucideIcon, MessageSquare, Webhook } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useMemo, useState } from "react";
import { AgentFace, type AgentFaceProps, FaceDisc } from "../../../components/AgentFace";
import { uiIcon } from "../../../components/icons";
import { AttentionCount, cn } from "../../../components/ui";
import { IconButton } from "../../../components/ui/button";
import { Pressable } from "../../../components/ui/pressable";
import type { BotConversationSummary, CloudBotRecord } from "../../../lib/api";
import { useNow } from "../../../lib/hooks";
import { needYou } from "../../chrome/ActivityRail";
import { agentLabel } from "../../client";
import { sanitize } from "../../contract";
import { installRailTree } from "../rail-tree";
import { BotFace } from "./BotFace";
import {
	type BotAttentionFeed,
	type ControlledAgent,
	conversationGroup,
	conversationTitle,
	resolveHomeConversation,
	selectBotActivity,
	selectBotNeeds,
} from "./botActivity";
import { formatTimeAgo, isBotPaused } from "./types";

/** Running agents and conversations that a Bot shows before `N more`. */
const RUNNING_SHOWN = 4;

/** What started the conversation; Bot Home shows the same picture. */
function OriginFace({ conv }: { conv: BotConversationSummary }) {
	const Icon: LucideIcon = conv.logicalKey?.startsWith("hook:")
		? Webhook
		: conversationGroup(conv) === "automations"
			? CalendarClock
			: MessageSquare;
	return (
		<FaceDisc dim={24} ring="think">
			<span className="agent-face-art">
				<Icon {...uiIcon(14)} />
			</span>
		</FaceDisc>
	);
}

export interface BotSidebarTreeProps {
	listRef: RefObject<HTMLDivElement | null>;
	/** In the order of the server, already filtered by the search. */
	bots: readonly CloudBotRecord[];
	/** By Bot, from all Bots, so that a search does not change a face. */
	slots: ReadonlyMap<string, number>;
	attention?: BotAttentionFeed | undefined;
	/** Known conversations of all Bots. */
	conversations: readonly BotConversationSummary[];
	agents: readonly ControlledAgent[];
	/** The home chat of a Bot where the owner of the selection says it. */
	homeConversationIds?: ReadonlyMap<string, string> | undefined;
	selectedBotId?: string | undefined;
	selectedConversationId?: string | undefined;
	draftIntent?: "home" | "new" | undefined;
	expandedBots: readonly string[];
	onExpandedBotsChange: (botIds: string[]) => void;
	telemetrySource?: AgentFaceProps["telemetrySource"];
	onSelectBot: (botId: string) => void;
	onOpenHomeChat: (botId: string) => void;
	onSelectConversation: (botId: string, convId: string) => void;
	onOpenAgent?: ((nodeId: string, agentId: string) => void) | undefined;
	/** Opens the conversation switcher of the canvas. */
	onOpenSwitcher?: ((botId: string) => void) | undefined;
	/** In place of the list, for example while it loads. */
	children?: ReactNode;
}

export function BotSidebarTree({
	listRef,
	bots,
	selectedBotId,
	expandedBots,
	onExpandedBotsChange,
	children,
	...tree
}: BotSidebarTreeProps) {
	const now = useNow(true, 30_000);
	useEffect(() => (listRef.current ? installRailTree(listRef.current) : undefined), [listRef]);

	// The open Bot is unfolded by itself. Folding it lasts until another one opens, and is not kept.
	const [folded, setFolded] = useState<string>();
	const [lastSelected, setLastSelected] = useState(selectedBotId);
	if (lastSelected !== selectedBotId) {
		setLastSelected(selectedBotId);
		setFolded(undefined);
	}

	const toggle = (botId: string, open: boolean) => {
		if (open) {
			onExpandedBotsChange(expandedBots.filter((id) => id !== botId));
			setFolded(botId === selectedBotId ? botId : undefined);
		} else if (botId === selectedBotId) setFolded(undefined);
		else onExpandedBotsChange([...expandedBots.filter((id) => id !== botId), botId]);
	};

	return (
		<div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" data-bots-list="">
			{children ?? (
				<ul className="space-y-0.5">
					{bots.map((bot) => {
						const selected = bot.id === selectedBotId;
						const open = selected ? folded !== bot.id : expandedBots.includes(bot.id);
						return (
							<BotBranch key={bot.id} {...tree} bot={bot} now={now} selected={selected} open={open} onToggle={() => toggle(bot.id, open)} />
						);
					})}
				</ul>
			)}
		</div>
	);
}

type BotBranchProps = Omit<
	BotSidebarTreeProps,
	"listRef" | "bots" | "selectedBotId" | "expandedBots" | "onExpandedBotsChange" | "children"
> & {
	bot: CloudBotRecord;
	now: number;
	selected: boolean;
	open: boolean;
	onToggle: () => void;
};

function BotBranch({
	bot,
	now,
	selected,
	open,
	onToggle,
	slots,
	attention,
	conversations,
	agents,
	homeConversationIds,
	selectedConversationId,
	draftIntent = "home",
	telemetrySource,
	onSelectBot,
	onOpenHomeChat,
	onSelectConversation,
	onOpenAgent,
	onOpenSwitcher,
}: BotBranchProps) {
	const [showAll, setShowAll] = useState(false);
	const own = useMemo(() => conversations.filter((conv) => conv.botId === bot.id), [bot.id, conversations]);
	const activity = useMemo(() => selectBotActivity(bot, own, agents), [agents, bot, own]);
	const waiting = useMemo(() => selectBotNeeds(attention, bot).count, [attention, bot]);

	const row = `bot:${bot.id}`;
	const name = sanitize(bot.name);
	const homeId = homeConversationIds ? homeConversationIds.get(bot.id) : resolveHomeConversation(bot.id, own)?.id;
	const home = own.find((conv) => conv.id === homeId);
	const homeAt = home && (home.lastTurnAt ?? home.updatedAt ?? home.createdAt);

	const runningConversations = activity.conversations.filter((conv) => conv.id !== homeId);
	const running = [
		...activity.agents.map((entry) => ({ kind: "agent" as const, key: entry.key, entry })),
		...runningConversations.map((conv) => ({ kind: "conversation" as const, key: conv.id, conv })),
	];
	const shown = showAll ? running : running.slice(0, RUNNING_SHOWN);
	const earlier = own.filter((conv) => conv.id !== homeId && !runningConversations.includes(conv));

	const onHome = selected && (selectedConversationId ? selectedConversationId === homeId : draftIntent === "home");
	const onShown = selected && shown.some((item) => item.kind === "conversation" && item.key === selectedConversationId);
	const onEarlier = selected && !onHome && !onShown && earlier.some((conv) => conv.id === selectedConversationId);
	// The fill marks the place that is open. While no row below stands for it, the Bot does.
	const current = selected && (!open || !(onHome || onShown || onEarlier));

	const paused = isBotPaused(bot);
	const pausedWord = bot.enabled ? "Paused" : "Disabled";
	const since = formatTimeAgo(activity.lastActivityAt, now);
	const line =
		activity.workingCount > 0
			? { text: `${activity.workingCount} working`, tone: "text-subtle" }
			: paused
				? { text: pausedWord, tone: "text-yellow" }
				: since
					? { text: since === "now" ? "now" : `${since} ago`, tone: "text-subtle" }
					: undefined;

	return (
		<li>
			<div className="group relative">
				<Pressable
					variant="row"
					aria-expanded={open}
					aria-current={current ? "true" : undefined}
					data-active={current ? "true" : undefined}
					data-bot-row={bot.id}
					data-bot-selected={selected ? "" : undefined}
					data-sidebar-row={row}
					data-sidebar-toggle="[data-bot-fold]"
					onClick={() => onSelectBot(bot.id)}
					className="flex h-11 gap-2 rounded-sm px-2 ws-nav-row focus-visible:ring-inset pointer-coarse:pr-12"
				>
					<BotFace
						botId={bot.id}
						name={name}
						slotIndex={slots.get(bot.id) ?? 0}
						state={activity.face}
						workingAgentCount={activity.workingAgentCount}
						dim={32}
					/>
					<span className="min-w-0 flex-1">
						<span className="block truncate text-ui leading-[18px] font-medium text-ink">{name}</span>
						{line && (
							<span className={cn("block truncate text-meta leading-4 tnum", line.tone)} data-bot-line="">
								{line.text}
							</span>
						)}
						{paused && line?.text !== pausedWord && <span className="sr-only">{pausedWord}</span>}
					</span>
					<AttentionCount
						count={waiting}
						label={needYou(waiting)}
						data-bot-needs-badge={bot.id}
						className="group-hover:opacity-0 group-has-[:focus-visible]:opacity-0 pointer-coarse:opacity-100"
					/>
				</Pressable>
				<IconButton
					label={`${open ? "Fold" : "Unfold"} ${name}`}
					size="icon-xs"
					// The arrow keys fold from the row, so Tab does not stop here a second time.
					tabIndex={-1}
					data-bot-fold=""
					data-sidebar-action-for={row}
					onClick={onToggle}
					className="absolute top-1/2 right-1.5 -translate-y-1/2 opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 pointer-coarse:size-11 pointer-coarse:opacity-100"
				>
					<ChevronRight {...uiIcon(14)} className={cn("transition-transform motion-reduce:transition-none", open && "rotate-90")} />
				</IconButton>
			</div>
			{open && (
				<ul className="mt-0.5 space-y-0.5 pb-2" aria-label={`Work of ${name}`} data-bot-children={bot.id}>
					<ChildRow
						id={`${row}:chat`}
						parent={row}
						lead={<MessageSquare {...uiIcon()} className="text-muted" />}
						title="Chat"
						age={formatTimeAgo(homeAt, now)}
						current={onHome}
						onClick={() => onOpenHomeChat(bot.id)}
						data-bot-child="chat"
					/>
					{shown.map((item) =>
						item.kind === "agent" ? (
							<ChildRow
								key={item.key}
								id={`${row}:agent:${item.key}`}
								parent={row}
								lead={
									<AgentFace
										agent={item.entry.agent}
										node={item.entry.nodeId}
										dim={24}
										offline={!item.entry.online}
										telemetrySource={telemetrySource}
									/>
								}
								title={sanitize(agentLabel(item.entry.agent))}
								age={formatTimeAgo(item.entry.at, now)}
								onClick={() => onOpenAgent?.(item.entry.nodeId, item.entry.agent.agentId)}
								data-bot-child="agent"
								data-bot-child-agent={item.entry.agent.agentId}
							/>
						) : (
							<ChildRow
								key={item.key}
								id={`${row}:conv:${item.key}`}
								parent={row}
								lead={<OriginFace conv={item.conv} />}
								title={sanitize(conversationTitle(item.conv))}
								age={formatTimeAgo(item.conv.lastTurnAt ?? item.conv.updatedAt ?? item.conv.createdAt, now)}
								current={selected && item.key === selectedConversationId}
								onClick={() => onSelectConversation(bot.id, item.key)}
								data-bot-child="conversation"
								data-bot-child-conversation={item.key}
							/>
						),
					)}
					{running.length > RUNNING_SHOWN && (
						<ChildRow
							id={`${row}:more`}
							parent={row}
							quiet
							title={showAll ? "Fewer" : `${running.length - RUNNING_SHOWN} more`}
							onClick={() => setShowAll(!showAll)}
							aria-expanded={showAll}
							data-bot-child="more"
						/>
					)}
					{earlier.length > 0 && onOpenSwitcher && (
						<ChildRow
							id={`${row}:earlier`}
							parent={row}
							quiet
							lead={<ChevronRight {...uiIcon(14)} />}
							title={`${earlier.length} earlier`}
							current={onEarlier}
							onClick={() => onOpenSwitcher(bot.id)}
							aria-haspopup="dialog"
							data-bot-child="earlier"
						/>
					)}
				</ul>
			)}
		</li>
	);
}

function ChildRow({
	id,
	parent,
	lead,
	title,
	age,
	current = false,
	quiet = false,
	onClick,
	...attrs
}: {
	id: string;
	parent: string;
	lead?: ReactNode;
	title: string;
	age?: string;
	current?: boolean;
	quiet?: boolean;
	onClick: () => void;
	"aria-expanded"?: boolean;
	"aria-haspopup"?: "dialog";
	[data: `data-${string}`]: string;
}) {
	return (
		<li>
			<Pressable
				variant="row"
				aria-current={current ? "true" : undefined}
				data-active={current ? "true" : undefined}
				data-sidebar-row={id}
				data-sidebar-parent={parent}
				onClick={onClick}
				// 12 + 12 px to the middle of the lead: the axis of the 32 px faces above.
				className="flex h-7 gap-3 rounded-sm pr-2 pl-3 ws-nav-row focus-visible:ring-inset pointer-coarse:h-11"
				{...attrs}
			>
				<span className="grid size-6 shrink-0 place-items-center">{lead}</span>
				<span className={cn("min-w-0 flex-1 truncate text-ui", quiet ? "text-subtle" : "text-ink", current && "font-medium")}>{title}</span>
				{age && <span className="shrink-0 text-meta font-normal text-subtle tnum">{age}</span>}
			</Pressable>
		</li>
	);
}
