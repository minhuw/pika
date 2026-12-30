import { Plus, Server } from "lucide-react";
import { type MutableRefObject, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { KubaiBotsEmptyHero } from "../../components/KubaiIcons";
import { cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import { Tabs, TabsList, TabsTab } from "../../components/ui-shadcn/tabs";
import type {
	BotWebhookSecretResponse,
	CreateBotAutomationRequest,
	CreateBotRequest,
	CreateBotWebhookRequest,
	UpdateBotAutomationRequest,
	UpdateBotRequest,
	UpdateBotWebhookRequest,
} from "../../lib/api";
import { ShowSidebarButton, useTopBar } from "../chrome/SidebarColumn";
import type { NodeView } from "../client";
import {
	type AgentCommand,
	type AgentContextCategory,
	type AgentContextDetailsResult,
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
import { BotAutomationsTab } from "./bots/BotAutomationsTab";
import { type BotChatSpawnInput, BotChatTab } from "./bots/BotChatTab";
import { BotIdentityTab } from "./bots/BotIdentityTab";
import { BotOverviewTab } from "./bots/BotOverviewTab";
import { NewBotDialog } from "./bots/NewBotDialog";
import { BOT_WORKSPACE_TABS, type BotDetailData, type BotWorkspaceTab, resolveNodeName, type WebhookDeliveriesMap } from "./bots/types";
import type { UnreadTurn } from "./inbox";
import type { HarnessModelProvider } from "./modelPreferences";
import { SidebarSearch } from "./SidebarSearch";
import { SidebarHeader, useSidebarSearch } from "./sidebarShared";

export type { BotChatSpawnInput } from "./bots/BotChatTab";
export { NewBotDialog } from "./bots/NewBotDialog";
export type { BotDetailData, BotWorkspaceTab, WebhookDeliveriesMap } from "./bots/types";


export interface BotsSidebarProps {
	bots: readonly BotRecord[];
	nodes: readonly NodeView[];
	selectedBotId?: string;
	loading?: boolean;
	/** By bot: how the unread turn of the chat ended that its page opens. */
	unreadChats?: ReadonlyMap<string, UnreadTurn>;
	onSelectBot: (botId: string) => void;
	onCreateBot: (input: CreateBotRequest) => Promise<void>;
	commands?: MutableRefObject<PageCommands>;
}

function UnreadMark({ how }: { how: UnreadTurn }) {
	const failed = how === "failed";
	return (
		<span className={cx("ml-auto flex shrink-0 items-center gap-1.5 pl-2 font-medium tnum", failed ? "text-red" : "text-muted")} data-bot-unread="">
			<span className={cx("size-1.5 shrink-0 rounded-full", failed ? "bg-red-glyph" : "bg-green-glyph")} aria-hidden="true" data-bot-unread-dot="" />
			{failed ? "1 failed" : "1 unread"}
		</span>
	);
}

export function BotsSidebar({
	bots,
	nodes,
	selectedBotId,
	loading = false,
	unreadChats,
	onSelectBot,
	onCreateBot,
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
			<SidebarHeader headerAttr="data-bots-header" heading="Bots" quiet />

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
					onClick={() => setCreateOpen(true)}
					data-new-bot=""
					className="group flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-ui font-medium text-ink transition-colors duration-[120ms] ws-nav-row"
				>
					<Plus {...uiIcon()} className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" />
					<span className="min-w-0 flex-1 truncate">New bot</span>
				</button>
			</div>

			<div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" data-bots-list="">
				{loading && bots.length === 0 ? (
					<p className="px-2 py-2 text-talk text-subtle">Loading bots…</p>
				) : filtered.length === 0 ? (
					<p className="px-2 py-2 text-talk text-subtle" data-bots-sidebar-empty="">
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
							const unread = unreadChats?.get(bot.id);
							return (
								<li key={bot.id}>
									<button
										type="button"
										aria-current={active ? "true" : undefined}
										data-active={active ? "true" : undefined}
										data-bot-row={bot.id}
										onClick={() => onSelectBot(bot.id)}
										className="group flex min-h-11 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left ws-nav-row focus-visible:-outline-offset-2"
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
											<span className={cx("block truncate text-ui", active ? "font-medium text-ink" : "text-muted group-hover:text-ink")}>
												{sanitize(bot.name)}
											</span>
											<span className="flex min-w-0 text-meta text-subtle">
												<span className="min-w-0 truncate">{sanitize(hostName)}</span>
												<span className="shrink-0 whitespace-pre">{!bot.enabled ? " · Paused" : bot.hostNodeId && !online ? " · Offline" : ""}</span>
												{unread && <UnreadMark how={unread} />}
											</span>
										</span>
										{needsCount > 0 && (
											<span
												className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-xs bg-yellow-soft px-1 text-meta font-medium text-yellow tnum"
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
	loading?: boolean;
	error?: string | null;
	onDismissError?: () => void;
	activeTab: BotWorkspaceTab;
	onSelectTab: (tab: BotWorkspaceTab) => void;
	deliveriesByWebhook: WebhookDeliveriesMap;
	providersByNode?: ReadonlyMap<string, readonly HarnessModelProvider[]>;
	clientRoleOf?: (nodeId: string) => ClientRole | undefined;
	resolveCommands?: (nodeId: string, agentId: string | undefined) => readonly AgentSlashCommand[];
	storeOwnedOptimistic?: boolean;
	onConnectProvider?: (nodeId: string, providerId?: string) => void;
	onCreateBot: (input: CreateBotRequest) => Promise<void>;
	onUpdateBot: (botId: string, input: UpdateBotRequest) => Promise<void>;
	onDeleteBot: (botId: string) => Promise<void>;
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
	onReadContextDetails?: (nodeId: string, agentId: string, category: AgentContextCategory) => Promise<AgentContextDetailsResult>;
	onCommandAgent: (nodeId: string, agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarmAgent?: (nodeId: string, agentId: string) => void;
	onRespondAgent: (nodeId: string, agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStopAgent: (nodeId: string, agentId: string, signal?: AgentSignal) => Promise<void>;
	/** The way to dismiss the notice of a restart on a node; undefined for a node that is too old for it. */
	dismissInterruptionOn?: (nodeId: string) => ((agentId: string) => Promise<void>) | undefined;
	onStopAgentTask?: (nodeId: string, agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onChangeServiceTier?: (nodeId: string, agentId: string, tier: ServiceTier) => void | Promise<void>;
	onSelectChatroom?: (roomName: string) => void;
}

export function BotsCanvas({
	bots,
	detail,
	nodes,
	loading = false,
	error,
	onDismissError,
	activeTab,
	onSelectTab,
	deliveriesByWebhook,
	providersByNode,
	clientRoleOf,
	resolveCommands,
	storeOwnedOptimistic = false,
	onConnectProvider,
	onCreateBot,
	onUpdateBot,
	onDeleteBot,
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
	onReadContextDetails,
	onCommandAgent,
	onPrewarmAgent,
	onRespondAgent,
	onStopAgent,
	dismissInterruptionOn,
	onStopAgentTask,
	onChangeServiceTier: _onChangeServiceTier,
	onSelectChatroom,
}: BotsCanvasProps) {
	const topBar = useTopBar();
	const [createOpen, setCreateOpen] = useState(false);

	const bot = detail?.bot ?? null;
	const hostNode = useMemo(() => (bot?.hostNodeId ? nodes.find((n) => n.info.id === bot.hostNodeId) : undefined), [bot?.hostNodeId, nodes]);
	const nodeNames = useMemo(() => nodes.map((n) => ({ id: n.info.id, name: n.info.name })), [nodes]);
	const hostCanRpc = Boolean(hostNode && hostNode.link.kind === "ready");

	const openNeedsCount = useMemo(() => {
		if (!detail) return 0;
		return detail.needs.filter((item) => item.status === "open").length;
	}, [detail]);

	const hostProviders = hostNode && providersByNode ? (providersByNode.get(hostNode.info.id) ?? []) : [];

	const errorBar = error && (
		<div className="shrink-0 border-b border-line bg-red-soft px-4 py-2 text-meta text-red" role="alert" data-bots-error="">
			<div className="mx-auto flex max-w-[820px] items-center justify-between gap-2">
				<span>{error}</span>
				{onDismissError && (
					<button type="button" onClick={onDismissError} className="text-ui underline">
						Dismiss
					</button>
				)}
			</div>
		</div>
	);

	if (!bot) {
		return (
			<div className="flex min-h-0 flex-1 flex-col bg-[var(--ws-inset,var(--color-page))] text-ink" data-bots-canvas="">
				<header className={cx("flex h-11 shrink-0 items-center gap-2 border-b border-line pr-3", topBar.className ?? "pl-4")} data-bots-top-strip="" {...topBar.attrs}>
					<ShowSidebarButton />
					<span className="text-ui font-semibold text-ink">Bots</span>
				</header>
				{errorBar}
				<div className="flex min-h-0 flex-1 items-center justify-center p-8" data-bots-empty="">
					{loading && bots.length > 0 ? (
						<p className="text-talk text-subtle" role="status">
							Loading bot…
						</p>
					) : (
						<div className="max-w-[440px] space-y-3 text-center">
							<div className="flex justify-center">
								<KubaiBotsEmptyHero size={44} />
							</div>
							<h2 className="text-heading font-semibold text-ink">
								{bots.length === 0 ? "Create your first Bot" : "Select a Bot"}
							</h2>
							<p className="text-talk text-muted">
								Named autonomous assistants with portable <code className="code-chip">SOUL.md</code> and{" "}
								<code className="code-chip">MEMORY.md</code>, runtime-enforced permissions, schedules, signed webhooks, and a cross-machine
								Needs you inbox.
							</p>
							<div className="pt-1">
								<Button type="button" size="md" onClick={() => setCreateOpen(true)} data-empty-new-bot="">
									<Plus {...uiIcon(14)} />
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
				className={cx("flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line bg-[var(--ws-inset,var(--color-page))] pr-3", topBar.className ?? "pl-4")}
				data-bots-top-strip=""
				{...topBar.attrs}
			>
				<div className="flex min-w-0 items-center gap-1.5">
					<ShowSidebarButton />
					<h1 className="min-w-0 truncate text-ui font-semibold text-ink" data-bot-title="">
						{sanitize(bot.name)}
					</h1>

					{!bot.enabled && (
						<span className="shrink-0 rounded-xs bg-soft px-1.5 py-0.5 text-meta font-medium text-subtle">Paused</span>
					)}

					<span className="mx-0.5 h-3.5 w-px shrink-0 bg-line" aria-hidden="true" />

					{/* Host Machine Status */}
					<span
						className="inline-flex h-7 max-w-[240px] min-w-0 items-center gap-1.5 rounded-sm px-2 text-ui text-muted"
						data-bot-host-badge=""
					>
						<span
							className={cx("size-1.5 shrink-0 rounded-full", bot.hostNodeId ? (hostOnline ? "bg-green-glyph" : "bg-subtle") : "bg-subtle/60")}
							aria-hidden="true"
						/>
						<Server {...uiIcon(14)} className="shrink-0 text-muted" />
						<span className="min-w-0 truncate text-ink">{sanitize(hostName)}</span>
						{bot.hostNodeId && !hostOnline && <span className="shrink-0 text-meta text-subtle">offline</span>}
					</span>
				</div>

				{/* 4 clean borderless tabs */}
				<Tabs
					value={activeTab}
					onValueChange={(value) => {
						if (typeof value === "string") onSelectTab(value as BotWorkspaceTab);
					}}
					className="shrink-0"
				>
					<TabsList variant="pill" render={<nav />} aria-label="Bot workspace sections" data-bot-tabs="">
						{BOT_WORKSPACE_TABS.map((tab) => {
							const selected = activeTab === tab.id;
							return (
								<TabsTab key={tab.id} value={tab.id} data-bot-tab={tab.id} data-active={selected ? "true" : undefined}>
									<span>{tab.label}</span>
									{tab.id === "overview" && openNeedsCount > 0 && (
										<span
											className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-xs bg-yellow-soft px-1 text-meta font-medium text-yellow tnum"
											data-bot-tab-needs-count={openNeedsCount}
										>
											{openNeedsCount}
										</span>
									)}
								</TabsTab>
							);
						})}
					</TabsList>
				</Tabs>
			</header>

			{errorBar}

			{activeTab === "chat" && (
				<BotChatTab
					key={bot.id}
					bot={bot}
					hostNode={hostNode}
					chatAgent={undefined}
					chatThread={undefined}
					providers={hostProviders}
					clientRole={hostNode && clientRoleOf ? clientRoleOf(hostNode.info.id) : undefined}
					mutationMeta={undefined}
					availableCommands={hostNode && resolveCommands ? resolveCommands(hostNode.info.id, undefined) : undefined}
					storeOwnedOptimistic={storeOwnedOptimistic}
					onConnectProvider={hostNode && onConnectProvider ? (providerId) => onConnectProvider(hostNode.info.id, providerId) : undefined}
					onSpawnChat={(input) => (hostNode ? onSpawnBotChat(hostNode.info.id, bot.id, input) : Promise.resolve())}
					onAttach={(agentId) => hostNode && onAttachAgent(hostNode.info.id, agentId)}
					onDetach={(agentId) => hostNode && onDetachAgent(hostNode.info.id, agentId)}
					onLoadMore={
						hostNode && onLoadMoreEntries ? (agentId, beforeEntryId) => onLoadMoreEntries(hostNode.info.id, agentId, beforeEntryId) : undefined
					}
					onReadEntry={hostNode && onReadEntry ? (agentId, entryId) => onReadEntry(hostNode.info.id, agentId, entryId) : undefined}
					onReadContextDetails={
						hostNode && onReadContextDetails ? (agentId, category) => onReadContextDetails(hostNode.info.id, agentId, category) : undefined
					}
					onCommand={(agentId, command) => (hostNode ? onCommandAgent(hostNode.info.id, agentId, command) : Promise.resolve())}
					onPrewarm={hostNode && onPrewarmAgent ? (agentId) => onPrewarmAgent(hostNode.info.id, agentId) : undefined}
					onRespond={(agentId, reqId, resp) => (hostNode ? onRespondAgent(hostNode.info.id, agentId, reqId, resp) : Promise.resolve())}
					onStop={(agentId, signal) => (hostNode ? onStopAgent(hostNode.info.id, agentId, signal) : Promise.resolve())}
					onDismissInterruption={hostNode ? dismissInterruptionOn?.(hostNode.info.id) : undefined}
					onStopTask={
						hostNode && onStopAgentTask ? (agentId, target) => onStopAgentTask(hostNode.info.id, agentId, target) : undefined
					}
				/>
			)}

			{activeTab === "overview" && (
				<BotOverviewTab
					bot={bot}
					nodes={nodes}
					runs={detail?.runs ?? []}
					needs={detail?.needs ?? []}
					automations={detail?.automations ?? []}
					hostCanRpc={hostCanRpc}
					onTriggerRun={(input) => onTriggerRun(bot.id, input)}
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
					key={bot.id}
					bot={bot}
					pauseStatus={detail?.pauseStatus ?? null}
					nodes={nodeNames}
					onUpdateBot={(input) => onUpdateBot(bot.id, input)}
					onUndoMemory={() => onUndoMemory(bot.id)}
					onDeleteBot={() => onDeleteBot(bot.id)}
					{...(onSelectChatroom ? { onSelectChatroom } : {})}
				/>
			)}
		</div>
	);
}
