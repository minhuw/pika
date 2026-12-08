import { Check, ChevronDown, Plus, Server } from "lucide-react";
import { type MutableRefObject, useMemo, useRef, useState } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { KubaiBotsEmptyHero } from "../../components/KubaiIcons";
import { cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import type {
	BotWebhookSecretResponse,
	CreateBotAutomationRequest,
	CreateBotRequest,
	CreateBotWebhookRequest,
	UpdateBotAutomationRequest,
	UpdateBotRequest,
	UpdateBotWebhookRequest,
} from "../../lib/api";
import { BAR_BUTTON, SidebarGlyph } from "../chrome/Chrome";
import { tip } from "../chrome/Tooltips";
import { type AgentThreadState, nodeSupportsBot, type NodeView } from "../client";
import {
	type AgentCommand,
	type AgentInfo,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentStopTaskResult,
	type AgentUIResponse,
	type BotNeedResolutionStatus,
	type BotRecord,
	type BotRunTriggerKind,
	type BotWebhookDeliveryRecord,
	type ClientRole,
	type ServiceTier,
	type StopTaskTarget,
	sanitize,
} from "../contract";
import type { PageCommands } from "../keys";
import type { AgentMutationMeta } from "../optimistic-ledger";
import { BotAutomationsTab } from "./bots/BotAutomationsTab";
import { type BotChatSpawnInput, BotChatTab } from "./bots/BotChatTab";
import { BotIdentityTab } from "./bots/BotIdentityTab";
import { BotOverviewTab } from "./bots/BotOverviewTab";
import { MoveHostDialog } from "./bots/MoveHostDialog";
import { NewBotDialog } from "./bots/NewBotDialog";
import { BOT_WORKSPACE_TABS, type BotDetailData, type BotWorkspaceTab, resolveNodeName, type WebhookDeliveriesMap } from "./bots/types";
import type { HarnessModelProvider } from "./modelPreferences";
import { SidebarSearch } from "./SidebarSearch";
import { SidebarHeader, useSidebarSearch } from "./sidebarShared";

export type { BotChatSpawnInput } from "./bots/BotChatTab";
export { MoveHostDialog } from "./bots/MoveHostDialog";
export { NewBotDialog } from "./bots/NewBotDialog";
export type { BotDetailData, BotWorkspaceTab, WebhookDeliveriesMap } from "./bots/types";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

export interface BotsSidebarProps {
	bots: readonly BotRecord[];
	nodes: readonly NodeView[];
	selectedBotId?: string;
	botsFeatureEnabled: boolean;
	loading?: boolean;
	darwinDesktop?: boolean;
	onSelectBot: (botId: string) => void;
	onCreateBot: (input: CreateBotRequest) => Promise<void>;
	onCollapse?: () => void;
	commands?: MutableRefObject<PageCommands>;
}

export function BotsSidebar({
	bots,
	nodes,
	selectedBotId,
	botsFeatureEnabled,
	loading = false,
	darwinDesktop = false,
	onSelectBot,
	onCreateBot,
	onCollapse,
	commands,
}: BotsSidebarProps) {
	const { query, setQuery, open: searchOpen, setOpen: setSearchOpen, inputRef: searchField } = useSidebarSearch(commands);
	const [createOpen, setCreateOpen] = useState(false);
	const listRef = useRef<HTMLDivElement>(null);

	const nodeById = useMemo(() => new Map(nodes.map((n) => [n.info.id, n] as const)), [nodes]);
	const needle = query.trim().toLowerCase();
	const filtered = useMemo(() => {
		if (!needle) return bots;
		return bots.filter((bot) => {
			const hostName = bot.hostNodeId ? (nodeById.get(bot.hostNodeId)?.info.name ?? bot.hostNodeId) : "";
			return (
				bot.name.toLowerCase().includes(needle) ||
				bot.slug.toLowerCase().includes(needle) ||
				hostName.toLowerCase().includes(needle)
			);
		});
	}, [bots, needle, nodeById]);

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-bots-sidebar="">
			<SidebarHeader
				darwinDesktop={darwinDesktop}
				headerAttr="data-bots-header"
				left={<h2 className="truncate text-[14px] font-semibold tracking-[-0.015em] text-ink">Bots</h2>}
				onCollapse={onCollapse}
			/>

			<SidebarSearch
				inputRef={searchField}
				open={searchOpen}
				value={query}
				onChange={setQuery}
				onClose={() => setSearchOpen(false)}
				onArrowDown={() => listRef.current?.querySelector<HTMLElement>("[data-bot-row]")?.focus()}
				placeholder="Filter bots…"
				ariaLabel="Search bots"
				inputAttrs={{ "data-bots-search": "", "data-rail-filter": "" }}
			/>

			<div className="shrink-0 space-y-1.5 px-2 pb-2">
				<button
					type="button"
					disabled={!botsFeatureEnabled}
					onClick={() => setCreateOpen(true)}
					data-new-bot=""
					className="group flex h-[28px] w-full items-center gap-2 rounded-[6px] px-2 text-left text-[13px] font-medium text-ink transition-colors duration-[120ms] ws-nav-row disabled:cursor-not-allowed disabled:opacity-45"
				>
					<Plus size={14} {...ICON} className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" />
					<span className="min-w-0 flex-1 truncate">New bot</span>
				</button>

				{!botsFeatureEnabled && (
					<p
						role="status"
						data-bots-sidebar-unavailable=""
						className="rounded-[6px] border border-[var(--ws-line,var(--color-line))] p-2.5 text-[11px] leading-[1.45] text-muted"
					>
						This server does not advertise the <code className="font-mono text-[11px] text-ink">bots</code> feature yet.
					</p>
				)}
			</div>

			<div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" data-bots-list="">
				{loading && bots.length === 0 ? (
					<p className="px-2 py-2 text-[12px] text-subtle">Loading bots…</p>
				) : filtered.length === 0 ? (
					<p className="px-2 py-2 text-[12px] text-subtle" data-bots-sidebar-empty="">
						{needle ? `No bots match “${query.trim()}”` : "No bots yet"}
					</p>
				) : (
					<ul className="space-y-0.5">
						{filtered.map((bot) => {
							const active = bot.id === selectedBotId;
							const host = bot.hostNodeId ? nodeById.get(bot.hostNodeId) : undefined;
							const online = Boolean(host?.info.online);
							const hostName = host?.info.name ?? (bot.hostNodeId || "Unassigned");
							const needsCount = bot.openNeedsCount ?? 0;
							return (
								<li key={bot.id}>
									<button
										type="button"
										aria-current={active ? "true" : undefined}
										data-active={active ? "true" : undefined}
										data-bot-row={bot.id}
										onClick={() => onSelectBot(bot.id)}
										className="group flex min-h-[38px] w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left ws-nav-row"
									>
										<span
											className={cx(
												"mt-[5px] size-2 shrink-0 self-start rounded-full",
												!bot.enabled ? "bg-subtle/60" : online ? "bg-green-glyph" : "bg-subtle",
											)}
											title={!bot.enabled ? "Paused" : online ? `${hostName} online` : `${hostName} offline`}
											aria-hidden="true"
										/>
										<span className="min-w-0 flex-1">
											<span className={cx("block truncate text-[13px] leading-[1.3]", active ? "font-medium text-ink" : "text-muted group-hover:text-ink")}>
												{sanitize(bot.name)}
											</span>
											<span className="block truncate text-[11px] leading-[1.3] text-subtle">
												{sanitize(hostName)}
												{!bot.enabled ? " · Paused" : bot.hostNodeId && !online ? " · Offline" : ""}
											</span>
										</span>
										{needsCount > 0 && (
											<span
												className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[4px] bg-yellow-soft px-1 text-[11px] font-medium text-yellow tnum"
												data-bot-needs-badge={bot.id}
											>
												{needsCount}
											</span>
										)}
									</button>
								</li>
							);
						})}
					</ul>
				)}
			</div>

			<NewBotDialog open={createOpen} nodes={nodes} onOpenChange={setCreateOpen} onCreate={onCreateBot} />
		</div>
	);
}

export interface BotsCanvasProps {
	bots: readonly BotRecord[];
	detail: BotDetailData | null;
	nodes: readonly NodeView[];
	botsFeatureEnabled: boolean;
	loading?: boolean;
	error?: string | null;
	onDismissError?: () => void;
	activeTab: BotWorkspaceTab;
	onSelectTab: (tab: BotWorkspaceTab) => void;
	sidebarOpen: boolean;
	onToggleSidebar?: () => void;
	darwinDesktop?: boolean;
	deliveriesByWebhook: WebhookDeliveriesMap;
	providersByNode?: ReadonlyMap<string, readonly HarnessModelProvider[]>;
	clientRoleOf?: (nodeId: string) => ClientRole | undefined;
	resolveCommands?: (nodeId: string, agentId: string | undefined) => readonly AgentSlashCommand[];
	supportsAtomicConfigOf?: (nodeId: string) => boolean;
	storeOwnedOptimistic?: boolean;
	onConnectProvider?: (nodeId: string, providerId?: string) => void;
	onCreateBot: (input: CreateBotRequest) => Promise<void>;
	onUpdateBot: (botId: string, input: UpdateBotRequest) => Promise<void>;
	onDeleteBot: (botId: string) => Promise<void>;
	onMoveBot: (botId: string, hostNodeId: string | null) => Promise<void>;
	onUndoMemory: (botId: string) => Promise<void>;
	onCreateAutomation: (botId: string, input: CreateBotAutomationRequest) => Promise<void>;
	onUpdateAutomation: (botId: string, autoId: string, input: UpdateBotAutomationRequest) => Promise<void>;
	onDeleteAutomation: (botId: string, autoId: string) => Promise<void>;
	onTriggerRun: (botId: string, input: { automationId?: string; triggerKind?: BotRunTriggerKind; prompt?: string }) => Promise<void>;
	onStopRun?: (botId: string, runId: string) => Promise<void>;
	onCreateWebhook: (botId: string, input: CreateBotWebhookRequest) => Promise<BotWebhookSecretResponse>;
	onUpdateWebhook: (botId: string, hookId: string, input: UpdateBotWebhookRequest) => Promise<void>;
	onDeleteWebhook: (botId: string, hookId: string) => Promise<void>;
	onRotateWebhook: (botId: string, hookId: string) => Promise<BotWebhookSecretResponse>;
	onLoadDeliveries: (botId: string, hookId: string) => Promise<readonly BotWebhookDeliveryRecord[]>;
	onResolveNeed: (botId: string, needId: string, status: BotNeedResolutionStatus, resolution?: string) => Promise<void>;
	onSpawnBotChat: (nodeId: string, botId: string, input: BotChatSpawnInput) => Promise<void>;
	onAttachAgent: (nodeId: string, agentId: string) => void;
	onDetachAgent: (nodeId: string, agentId: string) => void;
	onLoadMoreEntries?: (nodeId: string, agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (nodeId: string, agentId: string, entryId: string) => Promise<string>;
	onCommandAgent: (nodeId: string, agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarmAgent?: (nodeId: string, agentId: string) => void;
	onRespondAgent: (nodeId: string, agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStopAgent: (nodeId: string, agentId: string, signal?: AgentSignal) => Promise<void>;
	onStopAgentTask?: (nodeId: string, agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onChangeServiceTier?: (nodeId: string, agentId: string, tier: ServiceTier) => void | Promise<void>;
}

export function BotsCanvas({
	bots,
	detail,
	nodes,
	botsFeatureEnabled,
	loading = false,
	error,
	onDismissError,
	activeTab,
	onSelectTab,
	sidebarOpen,
	onToggleSidebar,
	darwinDesktop = false,
	deliveriesByWebhook,
	providersByNode,
	clientRoleOf,
	resolveCommands,
	supportsAtomicConfigOf,
	storeOwnedOptimistic = false,
	onConnectProvider,
	onCreateBot,
	onUpdateBot,
	onDeleteBot,
	onMoveBot,
	onUndoMemory,
	onCreateAutomation,
	onUpdateAutomation,
	onDeleteAutomation,
	onTriggerRun,
	onStopRun,
	onCreateWebhook,
	onUpdateWebhook,
	onDeleteWebhook,
	onRotateWebhook,
	onLoadDeliveries,
	onResolveNeed,
	onSpawnBotChat,
	onAttachAgent,
	onDetachAgent,
	onLoadMoreEntries,
	onReadEntry,
	onCommandAgent,
	onPrewarmAgent,
	onRespondAgent,
	onStopAgent,
	onStopAgentTask,
	onChangeServiceTier,
}: BotsCanvasProps) {
	const [createOpen, setCreateOpen] = useState(false);
	const [pendingMoveTarget, setPendingMoveTarget] = useState<{ nodeId: string | null; name: string; online: boolean } | null>(null);
	const [hostMenuOpen, setHostMenuOpen] = useState(false);

	const bot = detail?.bot ?? null;
	const hostNode = useMemo(() => (bot?.hostNodeId ? nodes.find((n) => n.info.id === bot.hostNodeId) : undefined), [bot?.hostNodeId, nodes]);
	const hostSupportsBot = nodeSupportsBot(hostNode);
	const hostCanRpc = Boolean(hostNode && hostNode.link.kind === "ready" && hostSupportsBot);
	const sortedNodes = useMemo(
		() => [...nodes].sort((a, b) => Number(b.info.online) - Number(a.info.online) || a.info.name.localeCompare(b.info.name)),
		[nodes],
	);
	const otherOnlineNodes = useMemo(
		() => sortedNodes.filter((n) => n.info.online && n.info.id !== bot?.hostNodeId),
		[bot?.hostNodeId, sortedNodes],
	);

	const openNeedsCount = useMemo(() => {
		if (!detail) return 0;
		return detail.needs.filter((item) => item.status === "open").length;
	}, [detail]);

	const chatAgent = useMemo<AgentInfo | undefined>(() => {
		if (!bot || !hostNode) return undefined;
		const matching = (hostNode.agents ?? []).filter(
			(a) => !a.archived && a.kind === "bot" && a.botId === bot.id && (!a.botTriggerKind || a.botTriggerKind === "chat"),
		);
		if (matching.length === 0) return undefined;
		return [...matching].sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))[0];
	}, [bot, hostNode]);

	const chatThread: AgentThreadState | undefined = chatAgent ? hostNode?.agentThreads?.get(chatAgent.agentId) : undefined;
	const chatMutationMeta: AgentMutationMeta | undefined = chatAgent ? hostNode?.agentMutationMeta?.get(chatAgent.agentId) : undefined;
	const hostProviders = hostNode && providersByNode ? (providersByNode.get(hostNode.info.id) ?? []) : [];

	if (!botsFeatureEnabled) {
		return (
			<div className="flex min-h-0 flex-1 flex-col bg-[var(--ws-inset,var(--color-page))] text-ink" data-bots-canvas="">
				<header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3" data-bots-top-strip="">
					{!sidebarOpen && onToggleSidebar && (
						<button type="button" className={BAR_BUTTON} aria-label="Show sidebar" onClick={onToggleSidebar} data-toggle-rail="">
							<SidebarGlyph open={false} />
						</button>
					)}
					<span className="text-[14px] font-semibold text-ink">Bots</span>
				</header>
				<div className="flex min-h-0 flex-1 items-center justify-center p-8" data-bots-feature-unavailable="">
					<div className="max-w-[420px] space-y-2 text-center">
						<div className="flex justify-center">
							<KubaiBotsEmptyHero size={44} />
						</div>
						<h2 className="text-[14px] font-semibold text-ink">Bots are not enabled on this server</h2>
						<p className="text-[13px] leading-[1.5] text-muted">
							Upgrade your Pika server to a build advertising the <code className="code-chip">bots</code> feature to create persistent
							autonomous assistants.
						</p>
					</div>
				</div>
			</div>
		);
	}

	if (!bot) {
		return (
			<div className="flex min-h-0 flex-1 flex-col bg-[var(--ws-inset,var(--color-page))] text-ink" data-bots-canvas="">
				<header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3" data-bots-top-strip="">
					{!sidebarOpen && onToggleSidebar && (
						<button type="button" className={BAR_BUTTON} aria-label="Show sidebar" onClick={onToggleSidebar} data-toggle-rail="">
							<SidebarGlyph open={false} />
						</button>
					)}
					<span className="text-[14px] font-semibold text-ink">Bots</span>
				</header>
				<div className="flex min-h-0 flex-1 items-center justify-center p-8" data-bots-empty="">
					{loading && bots.length > 0 ? (
						<p className="text-[13px] text-subtle" role="status">
							Loading bot…
						</p>
					) : (
						<div className="max-w-[440px] space-y-3 text-center">
							<div className="flex justify-center">
								<KubaiBotsEmptyHero size={44} />
							</div>
							<h2 className="text-[16px] font-semibold tracking-[-0.015em] text-ink">
								{bots.length === 0 ? "Create your first Bot" : "Select a Bot"}
							</h2>
							<p className="text-[13px] leading-[1.55] text-muted">
								Named autonomous assistants with portable <code className="code-chip">SOUL.md</code> and{" "}
								<code className="code-chip">MEMORY.md</code>, runtime-enforced permissions, schedules, signed webhooks, and a cross-machine
								Needs you inbox.
							</p>
							<div className="pt-1">
								<Button type="button" size="md" onClick={() => setCreateOpen(true)} data-empty-new-bot="">
									<Plus size={13} {...ICON} />
									<span>New bot</span>
								</Button>
							</div>
						</div>
					)}
				</div>
				<NewBotDialog open={createOpen} nodes={nodes} onOpenChange={setCreateOpen} onCreate={onCreateBot} />
			</div>
		);
	}

	const hostName = resolveNodeName(nodes, bot.hostNodeId);
	const hostOnline = Boolean(hostNode?.info.online);

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--ws-inset,var(--color-page))] text-ink" data-bots-canvas="" data-bot-id={bot.id}>
			{/* 44px calm top strip with Bot name, Host Machine Switcher, and 4 borderless tabs */}
			<header
				className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line bg-[var(--ws-inset,var(--color-page))] px-3"
				data-bots-top-strip=""
				{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
			>
				<div className="flex min-w-0 items-center gap-1.5">
					{!sidebarOpen && onToggleSidebar && (
						<button
							type="button"
							className={BAR_BUTTON}
							aria-pressed={false}
							aria-label="Show sidebar"
							onClick={onToggleSidebar}
							{...tip("Show sidebar", "sidebar.left")}
							data-toggle-rail=""
						>
							<SidebarGlyph open={false} />
						</button>
					)}

					<h1 className="min-w-0 truncate text-[14px] font-semibold tracking-[-0.014em] text-ink" data-bot-title="">
						{sanitize(bot.name)}
					</h1>

					{!bot.enabled && (
						<span className="shrink-0 rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] font-medium text-subtle">Paused</span>
					)}

					<span className="mx-0.5 h-3.5 w-px shrink-0 bg-line" aria-hidden="true" />

					{/* Compact Host Machine Switcher */}
					<DropdownMenu open={hostMenuOpen} onOpenChange={setHostMenuOpen} modal={false}>
						<DropdownMenuTrigger
							type="button"
							aria-label={`Host machine: ${hostName}. Move to machine`}
							data-bot-host-switcher=""
							className={cx(
								"inline-flex h-7 max-w-[240px] min-w-0 items-center gap-1.5 rounded-[6px] px-2 text-[12px] ws-ghost",
								hostMenuOpen && "bg-[var(--ws-active,var(--color-hover))] text-ink",
							)}
						>
							<span
								className={cx("size-1.5 shrink-0 rounded-full", bot.hostNodeId ? (hostOnline ? "bg-green-glyph" : "bg-subtle") : "bg-subtle/60")}
								aria-hidden="true"
							/>
							<Server size={12} {...ICON} className="shrink-0 text-muted" />
							<span className="min-w-0 truncate text-ink">{sanitize(hostName)}</span>
							{bot.hostNodeId && !hostOnline && <span className="shrink-0 text-[11px] text-subtle">offline</span>}
							<ChevronDown size={11} {...ICON} className="shrink-0 opacity-65" />
						</DropdownMenuTrigger>
						<DropdownMenuContent side="bottom" align="start" sideOffset={6} className="min-w-[230px]" data-bot-host-menu="">
							<DropdownMenuGroup>
								<DropdownMenuLabel>Move to machine…</DropdownMenuLabel>
								{sortedNodes.map((node) => {
									const isCurrent = node.info.id === bot.hostNodeId;
									const supports = nodeSupportsBot(node);
									return (
										<DropdownMenuItem
											key={node.info.id}
											onClick={() => {
												if (isCurrent) return;
												setPendingMoveTarget({ nodeId: node.info.id, name: node.info.name, online: node.info.online });
											}}
											data-bot-host-option={node.info.id}
											data-selected={isCurrent ? "true" : undefined}
										>
											<DropdownMenuIcon>{isCurrent ? <Check size={12} {...ICON} /> : null}</DropdownMenuIcon>
											<span
												className={cx("size-1.5 shrink-0 rounded-full", node.info.online ? "bg-green-glyph" : "bg-subtle")}
												aria-hidden="true"
											/>
											<span className={cx("min-w-0 truncate", isCurrent && "font-medium")}>{node.info.name}</span>
											<DropdownMenuHint className="ml-auto">
												{!node.info.online ? "Offline" : node.link.kind === "ready" && !supports ? "Update node" : "Online"}
											</DropdownMenuHint>
										</DropdownMenuItem>
									);
								})}
								{bot.hostNodeId && (
									<>
										<DropdownMenuSeparator />
										<DropdownMenuItem
											onClick={() => setPendingMoveTarget({ nodeId: null, name: "Unassigned", online: false })}
											data-bot-host-option="unassign"
										>
											<DropdownMenuIcon />
											<span className="text-muted">Unassign machine</span>
										</DropdownMenuItem>
									</>
								)}
							</DropdownMenuGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				</div>

				{/* 4 clean borderless tabs */}
				<nav role="tablist" aria-label="Bot workspace sections" className="flex shrink-0 items-center gap-0.5" data-bot-tabs="">
					{BOT_WORKSPACE_TABS.map((tab) => {
						const selected = activeTab === tab.id;
						return (
							<button
								key={tab.id}
								type="button"
								role="tab"
								aria-selected={selected}
								data-bot-tab={tab.id}
								data-active={selected ? "true" : undefined}
								onClick={() => onSelectTab(tab.id)}
								className={cx(
									"inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2.5 text-[13px] transition-colors duration-[120ms] outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
									selected
										? "bg-[var(--ws-active,var(--color-hover))] font-medium text-ink"
										: "text-muted hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink",
								)}
							>
								<span>{tab.label}</span>
								{tab.id === "overview" && openNeedsCount > 0 && (
									<span
										className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] bg-yellow-soft px-1 text-[11px] font-medium text-yellow tnum"
										data-bot-tab-needs-count={openNeedsCount}
									>
										{openNeedsCount}
									</span>
								)}
							</button>
						);
					})}
				</nav>
			</header>

			{error && (
				<div className="shrink-0 border-b border-line bg-red-soft px-4 py-2 text-[12px] text-red" role="alert" data-bots-error="">
					<div className="mx-auto flex max-w-[820px] items-center justify-between gap-2">
						<span>{error}</span>
						{onDismissError && (
							<button type="button" onClick={onDismissError} className="text-[12px] underline">
								Dismiss
							</button>
						)}
					</div>
				</div>
			)}

			{activeTab === "chat" && (
				<BotChatTab
					key={bot.id}
					bot={bot}
					hostNode={hostNode}
					hostSupportsBot={hostSupportsBot}
					chatAgent={chatAgent}
					chatThread={chatThread}
					providers={hostProviders}
					clientRole={hostNode && clientRoleOf ? clientRoleOf(hostNode.info.id) : undefined}
					mutationMeta={chatMutationMeta}
					availableCommands={hostNode && resolveCommands ? resolveCommands(hostNode.info.id, chatAgent?.agentId) : undefined}
					supportsAtomicConfig={Boolean(hostNode && supportsAtomicConfigOf?.(hostNode.info.id))}
					storeOwnedOptimistic={storeOwnedOptimistic}
					onConnectProvider={hostNode && onConnectProvider ? (providerId) => onConnectProvider(hostNode.info.id, providerId) : undefined}
					onSpawnChat={(input) => (hostNode ? onSpawnBotChat(hostNode.info.id, bot.id, input) : Promise.resolve())}
					onAttach={(agentId) => hostNode && onAttachAgent(hostNode.info.id, agentId)}
					onDetach={(agentId) => hostNode && onDetachAgent(hostNode.info.id, agentId)}
					onLoadMore={
						hostNode && onLoadMoreEntries ? (agentId, beforeEntryId) => onLoadMoreEntries(hostNode.info.id, agentId, beforeEntryId) : undefined
					}
					onReadEntry={hostNode && onReadEntry ? (agentId, entryId) => onReadEntry(hostNode.info.id, agentId, entryId) : undefined}
					onCommand={(agentId, command) => (hostNode ? onCommandAgent(hostNode.info.id, agentId, command) : Promise.resolve())}
					onPrewarm={hostNode && onPrewarmAgent ? (agentId) => onPrewarmAgent(hostNode.info.id, agentId) : undefined}
					onRespond={(agentId, reqId, resp) => (hostNode ? onRespondAgent(hostNode.info.id, agentId, reqId, resp) : Promise.resolve())}
					onStop={(agentId, signal) => (hostNode ? onStopAgent(hostNode.info.id, agentId, signal) : Promise.resolve())}
					onStopTask={
						hostNode && onStopAgentTask ? (agentId, target) => onStopAgentTask(hostNode.info.id, agentId, target) : undefined
					}
					onChangeServiceTier={
						hostNode && chatAgent && onChangeServiceTier
							? (tier) => onChangeServiceTier(hostNode.info.id, chatAgent.agentId, tier)
							: undefined
					}
					onRequestMoveMachine={() => {
						const candidate = otherOnlineNodes[0] ?? sortedNodes.find((n) => n.info.id !== bot.hostNodeId);
						if (candidate) {
							setPendingMoveTarget({ nodeId: candidate.info.id, name: candidate.info.name, online: candidate.info.online });
						} else {
							setHostMenuOpen(true);
						}
					}}
					hasOtherOnlineNodes={otherOnlineNodes.length > 0}
				/>
			)}

			{activeTab === "overview" && (
				<BotOverviewTab
					bot={bot}
					nodes={nodes}
					runs={detail?.runs ?? []}
					needs={detail?.needs ?? []}
					hostCanRpc={hostCanRpc}
					onResolveNeed={(needId, status, resolution) => onResolveNeed(bot.id, needId, status, resolution)}
					onStopRun={onStopRun ? (runId) => onStopRun(bot.id, runId) : undefined}
				/>
			)}

			{activeTab === "automations" && (
				<BotAutomationsTab
					bot={bot}
					automations={detail?.automations ?? []}
					webhooks={detail?.webhooks ?? []}
					deliveriesByWebhook={deliveriesByWebhook}
					hostCanRpc={hostCanRpc}
					onCreateAutomation={(input) => onCreateAutomation(bot.id, input)}
					onUpdateAutomation={(autoId, input) => onUpdateAutomation(bot.id, autoId, input)}
					onDeleteAutomation={(autoId) => onDeleteAutomation(bot.id, autoId)}
					onTriggerRun={(input) => onTriggerRun(bot.id, input)}
					onCreateWebhook={(input) => onCreateWebhook(bot.id, input)}
					onUpdateWebhook={(hookId, input) => onUpdateWebhook(bot.id, hookId, input)}
					onDeleteWebhook={(hookId) => onDeleteWebhook(bot.id, hookId)}
					onRotateWebhook={(hookId) => onRotateWebhook(bot.id, hookId)}
					onLoadDeliveries={(hookId) => onLoadDeliveries(bot.id, hookId)}
					onUpdateBot={(input) => onUpdateBot(bot.id, input)}
					onUndoMemory={() => onUndoMemory(bot.id)}
				/>
			)}

			{activeTab === "identity" && (
				<BotIdentityTab
					bot={bot}
					onUpdateBot={(input) => onUpdateBot(bot.id, input)}
					onUndoMemory={() => onUndoMemory(bot.id)}
					onDeleteBot={() => onDeleteBot(bot.id)}
				/>
			)}

			{pendingMoveTarget && (
				<MoveHostDialog
					open={Boolean(pendingMoveTarget)}
					botName={bot.name}
					fromNodeName={hostName}
					targetNodeId={pendingMoveTarget.nodeId}
					targetNodeName={pendingMoveTarget.name}
					targetNodeOnline={pendingMoveTarget.online}
					onOpenChange={(open) => {
						if (!open) setPendingMoveTarget(null);
					}}
					onConfirm={(nextHostId) => onMoveBot(bot.id, nextHostId)}
				/>
			)}
		</div>
	);
}
