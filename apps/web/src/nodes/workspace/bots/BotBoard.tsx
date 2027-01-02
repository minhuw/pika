/**
 * Four-column Bot item board (`Planned`, `In progress`, `Waiting`, `Closed`), shown in the canvas from 720 px.
 * Keeps its own layout without sharing components with `AgentBoardView`, while matching its 4-column grid rhythm.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { AgentFace } from "../../../components/AgentFace";
import { uiIcon } from "../../../components/icons";
import { Button } from "../../../components/ui/button";
import { EmptyState } from "../../../components/ui/empty-state";
import { Pressable } from "../../../components/ui/pressable";
import { Skeleton } from "../../../components/ui/skeleton";
import { StatusDot } from "../../../components/ui/status";
import { cn } from "../../../components/ui/utils";
import type { BotItemSummary } from "../../../lib/api";
import { useNow } from "../../../lib/hooks";
import type { BotItemsFeed } from "../../../pages/workspace/useBotItems";
import { agentLabel } from "../../client";
import { sanitize } from "../../contract";
import type { BotActivity, ControlledAgent } from "./botActivity";
import { BOT_ITEM_STATUS_META, indexAgentsByLink, linkedAgentsForItem } from "./botItems";
import { formatTimeAgo } from "./types";

const CLOSED_SHOWN = 20;
const CLOCK_MS = 30_000;
const NO_ITEMS: readonly BotItemSummary[] = [];

export interface BotBoardProps {
	botId: string;
	botName: string;
	items?: BotItemsFeed | undefined;
	activity: BotActivity;
	/** Item numbers that currently have an open question waiting for the owner. */
	askingItemNos?: ReadonlySet<number> | undefined;
	onOpenItem: (no: number) => void;
	onNewItem: () => void;
}

export function BotBoard({ botId, botName, items, activity, askingItemNos, onOpenItem, onNewItem }: BotBoardProps) {
	const rootRef = useRef<HTMLDivElement>(null);
	const now = useNow(true, CLOCK_MS);
	const [allClosedOf, setAllClosedOf] = useState<string | null>(null);
	const showAllClosed = allClosedOf === botId;

	useLayoutEffect(() => {
		rootRef.current?.focus({ preventScroll: true });
	}, [botId]);

	const openItems = items?.items ?? NO_ITEMS;
	const closedItems = items?.closed ?? NO_ITEMS;
	const closedTotal = items ? Math.max(items.closedCount, closedItems.length) : 0;
	const hasAnyItems = openItems.length > 0 || closedItems.length > 0 || closedTotal > 0;
	const initialLoading = Boolean(items && items.loading && !items.loaded && !hasAnyItems && items.error === null);

	const plannedItems = openItems.filter((item) => item.status === "planned");
	const inProgressItems = openItems.filter((item) => item.status === "in_progress");
	const waitingItems = openItems.filter((item) => item.status === "waiting");
	const shownClosed = showAllClosed ? closedItems : closedItems.slice(0, CLOSED_SHOWN);

	const agentsByLink = indexAgentsByLink(activity.agents);

	const columns: readonly {
		key: "planned" | "in_progress" | "waiting" | "closed";
		title: string;
		items: readonly BotItemSummary[];
		count: number;
		hasMore?: boolean;
		hiddenCount?: number;
	}[] = [
		{ key: "planned", title: "Planned", items: plannedItems, count: plannedItems.length },
		{ key: "in_progress", title: "In progress", items: inProgressItems, count: inProgressItems.length },
		{ key: "waiting", title: "Waiting", items: waitingItems, count: waitingItems.length },
		{
			key: "closed",
			title: "Closed",
			items: shownClosed,
			count: closedTotal,
			hasMore: closedItems.length > CLOSED_SHOWN,
			hiddenCount: closedItems.length - CLOSED_SHOWN,
		},
	];

	return (
		<div
			ref={rootRef}
			tabIndex={-1}
			role="region"
			aria-label={`Board for ${sanitize(botName)}`}
			className="min-h-0 flex-1 overflow-y-auto scroll-stable px-5 pb-4 outline-none"
			data-bot-board={botId}
		>
			{items?.error && (
				<div className="pt-4 pb-3 flex items-center justify-between gap-2 text-meta text-muted" role="alert" data-bot-board-error="">
					<span className="min-w-0 truncate" title={items.error}>
						Could not load items
					</span>
					<Button type="button" variant="ghost" size="xs" onClick={() => void items.refresh()} data-bot-board-retry="">
						Retry
					</Button>
				</div>
			)}

			{initialLoading ? (
				<div
					className={cn("grid grid-cols-4 items-start gap-3", !items?.error && "pt-4")}
					aria-busy="true"
					aria-label="Loading items"
					data-bot-board-loading=""
				>
					{columns.map((column) => (
						<section key={column.key} className="min-w-0 rounded-sm bg-soft p-2.5" aria-label={column.title}>
							<div className="sticky top-0 z-10 -mx-2.5 -mt-2.5 mb-2 flex items-baseline justify-between rounded-t-sm bg-soft px-3.5 pt-2.5 pb-2 text-meta font-medium text-subtle">
								<span>{column.title}</span>
							</div>
							<div className="space-y-1.5">
								<Skeleton className="h-14 w-full rounded-sm" />
								<Skeleton className="h-14 w-full rounded-sm" />
								<Skeleton className="h-14 w-full rounded-sm" />
							</div>
						</section>
					))}
				</div>
			) : !hasAnyItems ? (
				items?.error ? null : (
					<div className="pt-4">
						<EmptyState title="No items">
							<div className="mt-3">
								<Button type="button" variant="primary" size="sm" onClick={onNewItem} data-bot-board-empty-new="">
									New item
								</Button>
							</div>
						</EmptyState>
					</div>
				)
			) : (
				<div className={cn("grid grid-cols-4 items-start gap-3", !items?.error && "pt-4")} data-bot-board-columns="">
					{columns.map((column) => (
						<section
							key={column.key}
							data-bot-board-column={column.key}
							aria-label={column.title}
							className="min-w-0 rounded-sm bg-soft p-2.5"
						>
							<div
								className="sticky top-0 z-10 -mx-2.5 -mt-2.5 mb-2 flex items-baseline justify-between rounded-t-sm bg-soft px-3.5 pt-2.5 pb-2 text-meta font-medium text-subtle"
								data-bot-board-column-head={column.key}
							>
								<span>{column.title}</span>
								<span className="tabular-nums">{column.count}</span>
							</div>
							{column.items.length > 0 ? (
								<ul className="space-y-1.5">
									{column.items.map((item) => (
										<li key={item.no}>
											<BotBoardCard
												item={item}
												linkedAgents={linkedAgentsForItem(item, agentsByLink)}
												now={now}
												quiet={column.key === "closed"}
												asks={column.key !== "closed" && Boolean(askingItemNos?.has(item.no))}
												onOpen={() => onOpenItem(item.no)}
											/>
										</li>
									))}
									{column.hasMore && (
										<li>
											<Pressable
												variant="row"
												className="flex h-7 w-full items-center justify-center rounded-sm text-meta text-subtle hover:bg-hover hover:text-ink"
												aria-expanded={showAllClosed}
												onClick={() => setAllClosedOf(showAllClosed ? null : botId)}
												data-bot-board-closed-more=""
											>
												{showAllClosed ? "Fewer" : `${column.hiddenCount} more`}
											</Pressable>
										</li>
									)}
								</ul>
							) : (
								<p className="px-1 py-2 text-meta text-subtle">None</p>
							)}
						</section>
					))}
				</div>
			)}
		</div>
	);
}

function BotBoardCard({
	item,
	linkedAgents,
	now,
	quiet,
	asks = false,
	onOpen,
}: {
	item: BotItemSummary;
	linkedAgents: readonly ControlledAgent[];
	now: number;
	quiet: boolean;
	asks?: boolean;
	onOpen: () => void;
}) {
	const meta = BOT_ITEM_STATUS_META[item.status] ?? BOT_ITEM_STATUS_META.planned;
	const StatusIcon = meta.icon;
	const title = sanitize(item.title);
	const note = item.note ? sanitize(item.note) : undefined;
	const age = formatTimeAgo(item.status === "done" || item.status === "cancelled" ? (item.closedAt ?? item.updatedAt) : item.updatedAt, now);

	return (
		<Pressable
			variant="unstyled"
			onClick={onOpen}
			data-bot-board-card={String(item.no)}
			data-bot-board-status={item.status}
			className="block w-full rounded-sm border border-line bg-raised px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-blue-glyph dark:border-line-strong dark:bg-float dark:hover:bg-soft-hover"
		>
			<div className="flex min-w-0 items-center gap-1.5 text-meta text-subtle">
				<StatusIcon {...uiIcon(14)} className={cn("shrink-0", meta.tone)} aria-hidden="true" />
				<span className="sr-only">{meta.label}</span>
				<span className="shrink-0 font-mono tnum">#{item.no}</span>
				<span className="ml-auto flex shrink-0 items-center gap-1.5">
					{asks && <StatusDot tone="yellow" size="sm" label="Needs your answer" data-bot-board-card-asks={String(item.no)} />}
					{age && <span className="tnum">{age}</span>}
				</span>
			</div>
			<p className={cn("mt-1 text-ui font-medium [overflow-wrap:anywhere]", quiet ? "text-muted" : "text-ink")} data-bot-board-card-title="">
				{title}
			</p>
			{note && (
				<p className="mt-1 line-clamp-2 text-meta [overflow-wrap:anywhere] text-muted" data-bot-board-card-note="">
					{note}
				</p>
			)}
			{linkedAgents.length > 0 && (
				<div className="mt-1.5 space-y-1" data-bot-board-card-agents="">
					{linkedAgents.map((entry) => (
						<div key={entry.key} className="flex min-w-0 items-center gap-1.5 text-meta text-muted" data-bot-board-card-agent={entry.agent.agentId}>
							<AgentFace agent={entry.agent} node={entry.nodeId} dim={16} offline={!entry.online} className="shrink-0" />
							<span className="min-w-0 flex-1 truncate">{agentLabel(entry.agent)}</span>
						</div>
					))}
				</div>
			)}
		</Pressable>
	);
}
