import { Plus, Shield } from "lucide-react";
import { type MutableRefObject, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { KubaiBotsEmptyHero } from "../../components/KubaiIcons";
import { cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import { Tabs, TabsList, TabsTab } from "../../components/ui-shadcn/tabs";
import {
	ApiContext,
	type BotConversationSummary,
	type BotPauseActionResult,
	type BotPauseDrainStatus,
	type BotResumeActionResult,
	type BotWebhookSecretResponse,
	type CloudBotRecord,
	type CloudBotWebhookDelivery,
	type CreateBotAutomationRequest,
	type CreateBotRequest,
	type CreateBotWebhookRequest,
	type LogicalProject,
	type UpdateBotAutomationRequest,
	type UpdateBotRequest,
	type UpdateBotWebhookRequest,
} from "../../lib/api";
import { CloudApiClient, type CloudConversationSummary } from "../../lib/cloud";
import { CLOUD_BOTS_UNAVAILABLE_MESSAGE } from "../../lib/relay";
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
	type BotRunTriggerKind,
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
import {
	BOT_PRESET_LABEL,
	BOT_WORKSPACE_TABS,
	type BotDetailData,
	type BotWorkspaceTab,
	isBotPaused,
	resolveBotPreset,
	type WebhookDeliveriesMap,
} from "./bots/types";
import type { UnreadTurn } from "./inbox";
import type { HarnessModelProvider } from "./modelPreferences";
import { SidebarSearch } from "./SidebarSearch";
import { SidebarHeader, useSidebarSearch } from "./sidebarShared";

export type { BotChatSpawnInput } from "./bots/BotChatTab";
export { NewBotDialog } from "./bots/NewBotDialog";
export type { BotDetailData, BotViewRecord, BotWorkspaceTab, WebhookDeliveriesMap } from "./bots/types";

export interface BotsSidebarProps {
	bots: readonly CloudBotRecord[];
	/** Optional for backward compatibility; Cloud Bots require zero host nodes. */
	nodes?: readonly NodeView[];
	/** Optional logical Projects passed through to `NewBotDialog`. */
	projects?: readonly LogicalProject[];
	selectedBotId?: string;
	loading?: boolean;
	/** True when the connected server does not support Cloud Bots (e.g. standalone `pika-server`). */
	cloudUnavailable?: boolean;
	/** Optional human-readable explanation when Cloud Bots are unavailable. */
	cloudUnavailableMessage?: string | null;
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
	projects,
	selectedBotId,
	loading = false,
	cloudUnavailable = false,
	cloudUnavailableMessage,
	unreadChats,
	onSelectBot,
	onCreateBot,
	commands,
}: BotsSidebarProps) {
	const { query, setQuery, open: searchOpen, setOpen: setSearchOpen, inputRef: searchField } = useSidebarSearch(commands);
	const [createOpen, setCreateOpen] = useState(false);
	const listRef = useRef<HTMLDivElement>(null);
	const unavailableReasonId = useId();
	const unavailableMessage = cloudUnavailableMessage?.trim() || CLOUD_BOTS_UNAVAILABLE_MESSAGE;

	const needle = query.trim().toLowerCase();
	const filtered = useMemo(() => {
		if (!needle) return bots;
		return bots.filter((bot) => {
			const presetLabel = BOT_PRESET_LABEL[resolveBotPreset(bot)].toLowerCase();
			return (
				bot.name.toLowerCase().includes(needle) ||
				bot.slug.toLowerCase().includes(needle) ||
				presetLabel.includes(needle) ||
				(bot.description ?? "").toLowerCase().includes(needle)
			);
		});
	}, [bots, needle]);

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
					disabled={cloudUnavailable}
					title={cloudUnavailable ? unavailableMessage : undefined}
					aria-describedby={cloudUnavailable ? unavailableReasonId : undefined}
					onClick={() => {
						if (!cloudUnavailable) setCreateOpen(true);
					}}
					data-new-bot=""
					className="group flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-ui font-medium text-ink transition-colors duration-[120ms] ws-nav-row disabled:cursor-not-allowed disabled:opacity-50"
				>
					<Plus {...uiIcon()} className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" />
					<span className="min-w-0 flex-1 truncate">New bot</span>
				</button>
			</div>

			<div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" data-bots-list="">
				{loading && bots.length === 0 ? (
					<p className="px-2 py-2 text-talk text-subtle">Loading bots…</p>
				) : filtered.length === 0 ? (
					cloudUnavailable && !needle ? (
						<p id={unavailableReasonId} className="px-2 py-2 text-meta text-subtle" data-bots-sidebar-unavailable="">
							{unavailableMessage}
						</p>
					) : (
						<p className="px-2 py-2 text-talk text-subtle" data-bots-sidebar-empty="">
							{needle ? `No bots match “${query.trim()}”` : "No bots yet"}
						</p>
					)
				) : (
					<ul className="space-y-0.5">
						{filtered.map((bot) => {
							const active = bot.id === selectedBotId;
							const paused = isBotPaused(bot);
							const preset = resolveBotPreset(bot);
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
												paused ? "bg-yellow-glyph" : "bg-green-glyph",
											)}
											title={paused ? "Paused" : "Active"}
											aria-hidden="true"
										/>
										<span className="min-w-0 flex-1">
											<span className={cx("block truncate text-ui", active ? "font-medium text-ink" : "text-muted group-hover:text-ink")}>
												{sanitize(bot.name)}
											</span>
											<span className="flex min-w-0 items-center text-meta text-subtle">
												<span className="min-w-0 truncate font-mono">@{sanitize(bot.slug)}</span>
												<span className="shrink-0 whitespace-pre"> · {BOT_PRESET_LABEL[preset]}</span>
												<span className="shrink-0 whitespace-pre">{paused ? " · Paused" : " · Active"}</span>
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

			<NewBotDialog
				open={createOpen}
				{...(nodes ? { nodes } : {})}
				{...(projects ? { projects } : {})}
				cloudUnavailable={cloudUnavailable}
				{...(cloudUnavailable ? { cloudUnavailableMessage: unavailableMessage } : {})}
				onOpenChange={setCreateOpen}
				onCreate={onCreateBot}
			/>
		</div>
	);
}

interface LocalBotOverride {
	paused?: boolean;
	botEpoch?: number;
	pauseStatus?: BotPauseDrainStatus | null;
	projectIds?: readonly string[];
	conversations?: readonly BotConversationSummary[];
}

export interface BotsCanvasProps {
	bots: readonly CloudBotRecord[];
	detail: BotDetailData<CloudBotRecord> | null;
	nodes?: readonly NodeView[];
	projects?: readonly LogicalProject[];
	cloudClient?: CloudApiClient | null;
	/** Authoritative Cloud model providers from `GET /api/v1/cloud/models`. */
	cloudProviders?: readonly HarnessModelProvider[];
	/** Whether the server advertises Cloud SSE streaming (`capabilities.has("sse")`). */
	sseSupported?: boolean;
	selectedConversationId?: string;
	onSelectConversation?: (convId: string | undefined) => void;
	loading?: boolean;
	error?: string | null;
	onDismissError?: () => void;
	/** True when the connected server does not support Cloud Bots (e.g. standalone `pika-server`). */
	cloudUnavailable?: boolean;
	/** Optional human-readable explanation when Cloud Bots are unavailable. */
	cloudUnavailableMessage?: string | null;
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
	onPauseBot?: (botId: string) => Promise<BotPauseActionResult | void>;
	onResumeBot?: (botId: string) => Promise<BotResumeActionResult | void>;
	onRefreshPauseStatus?: (botId: string) => Promise<BotPauseDrainStatus | null | void>;
	onGrantProject?: (botId: string, projectId: string) => Promise<void>;
	onRevokeProject?: (botId: string, projectId: string) => Promise<void>;
	/** Retained optional for legacy caller compatibility. */
	onUndoMemory?: (botId: string) => Promise<void>;
	onCreateAutomation: (botId: string, input: CreateBotAutomationRequest) => Promise<void>;
	onUpdateAutomation: (botId: string, autoId: string, input: UpdateBotAutomationRequest) => Promise<void>;
	onDeleteAutomation: (botId: string, autoId: string) => Promise<void>;
	onTriggerRun?: (botId: string, input: { automationId?: string; triggerKind?: BotRunTriggerKind; prompt?: string }) => Promise<void>;
	onStopRun?: (botId: string, runId: string) => Promise<void>;
	onCreateWebhook: (botId: string, input: CreateBotWebhookRequest) => Promise<BotWebhookSecretResponse>;
	onUpdateWebhook: (botId: string, hookId: string, input: UpdateBotWebhookRequest) => Promise<void>;
	onDeleteWebhook: (botId: string, hookId: string) => Promise<void>;
	onRotateWebhook: (botId: string, hookId: string) => Promise<BotWebhookSecretResponse>;
	onLoadDeliveries: (botId: string, hookId: string) => Promise<readonly CloudBotWebhookDelivery[]>;
	onResolveNeed: (botId: string, needId: string, status: BotNeedResolutionStatus, resolution?: string) => Promise<void>;
	/** Retained optional for legacy caller/test compatibility; Cloud Bot chat runs via `CloudApiClient`. */
	onSpawnBotChat?: (nodeId: string, botId: string, input: BotChatSpawnInput) => Promise<void>;
	onAttachAgent?: (nodeId: string, agentId: string) => void;
	onDetachAgent?: (nodeId: string, agentId: string) => void;
	onLoadMoreEntries?: (nodeId: string, agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (nodeId: string, agentId: string, entryId: string) => Promise<string>;
	onReadContextDetails?: (nodeId: string, agentId: string, category: AgentContextCategory) => Promise<AgentContextDetailsResult>;
	onCommandAgent?: (nodeId: string, agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarmAgent?: (nodeId: string, agentId: string) => void;
	onRespondAgent?: (nodeId: string, agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStopAgent?: (nodeId: string, agentId: string, signal?: AgentSignal) => Promise<void>;
	dismissInterruptionOn?: (nodeId: string) => ((agentId: string) => Promise<void>) | undefined;
	onStopAgentTask?: (nodeId: string, agentId: string, target: StopTaskTarget) => Promise<AgentStopTaskResult>;
	onChangeServiceTier?: (nodeId: string, agentId: string, tier: ServiceTier) => void | Promise<void>;
	onSelectChatroom?: (roomName: string) => void;
}

export function BotsCanvas({
	bots,
	detail,
	nodes = [],
	projects,
	cloudClient,
	cloudProviders,
	sseSupported = false,
	selectedConversationId,
	onSelectConversation,
	loading = false,
	error,
	onDismissError,
	cloudUnavailable = false,
	cloudUnavailableMessage,
	activeTab,
	onSelectTab,
	deliveriesByWebhook,
	providersByNode,
	clientRoleOf,
	resolveCommands,
	onConnectProvider,
	onCreateBot,
	onUpdateBot,
	onDeleteBot,
	onPauseBot,
	onResumeBot,
	onRefreshPauseStatus,
	onGrantProject,
	onRevokeProject,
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
	onSelectChatroom,
}: BotsCanvasProps) {
	const api = useContext(ApiContext);
	const resolvedCloudClient = useMemo(() => cloudClient ?? (api ? new CloudApiClient(api) : null), [api, cloudClient]);
	const topBar = useTopBar();
	const unavailableReasonId = useId();
	const [createOpen, setCreateOpen] = useState(false);
	const [localConvId, setLocalConvId] = useState<string | undefined>(undefined);
	const [overridesByBot, setOverridesByBot] = useState<Record<string, LocalBotOverride>>({});
	const [loadedCloudProviders, setLoadedCloudProviders] = useState<readonly HarnessModelProvider[]>([]);

	// Load `/api/v1/cloud/models` on demand when Chat tab is open and caller did not supply `cloudProviders`.
	useEffect(() => {
		if (activeTab !== "chat" || cloudProviders !== undefined || !resolvedCloudClient) return;
		let cancelled = false;
		void resolvedCloudClient
			.listModels()
			.then((res) => {
				if (!cancelled && Array.isArray(res?.providers)) {
					setLoadedCloudProviders(res.providers);
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [activeTab, cloudProviders, resolvedCloudClient]);

	const rawBot = detail?.bot ?? null;
	const botId = rawBot?.id;

	// Clear stale local overrides when the bot prop updates from the server.
	useEffect(() => {
		if (!botId) return;
		setLocalConvId(undefined);
	}, [botId]);

	const activeConvId = selectedConversationId !== undefined ? selectedConversationId : localConvId;
	const handleSelectConv = useCallback(
		(convId: string | undefined) => {
			setLocalConvId(convId);
			onSelectConversation?.(convId);
		},
		[onSelectConversation],
	);

	const handleOpenConversation = useCallback(
		(convId: string) => {
			handleSelectConv(convId);
			onSelectTab("chat");
		},
		[handleSelectConv, onSelectTab],
	);

	const handleOpenChat = useCallback(() => {
		onSelectTab("chat");
	}, [onSelectTab]);

	const override = botId ? overridesByBot[botId] : undefined;
	const bot = useMemo<CloudBotRecord | null>(() => {
		if (!rawBot) return null;
		return {
			...rawBot,
			...(override?.paused !== undefined ? { paused: override.paused } : {}),
			...(override?.botEpoch !== undefined ? { botEpoch: override.botEpoch } : {}),
			...(override?.projectIds !== undefined ? { projectIds: [...override.projectIds] } : {}),
		};
	}, [override, rawBot]);

	const effectivePauseStatus = override && "pauseStatus" in override ? (override.pauseStatus ?? null) : (detail?.pauseStatus ?? null);
	const effectiveProjectIds = override?.projectIds ?? detail?.projectIds ?? bot?.projectIds ?? [];
	const effectiveConversations = useMemo<readonly BotConversationSummary[]>(() => {
		const base = detail?.conversations ?? [];
		const added = override?.conversations ?? [];
		if (added.length === 0) return base;
		const map = new Map<string, BotConversationSummary>();
		for (const c of base) map.set(c.id, c);
		for (const c of added) map.set(c.id, c);
		return [...map.values()];
	}, [detail?.conversations, override?.conversations]);

	const hostNode = useMemo(() => (bot?.hostNodeId ? nodes.find((n) => n.info.id === bot.hostNodeId) : undefined), [bot?.hostNodeId, nodes]);
	const nodeNames = useMemo(() => nodes.map((n) => ({ id: n.info.id, name: n.info.name })), [nodes]);

	const openNeedsCount = useMemo(() => {
		if (!detail) return 0;
		return detail.needs.filter((item) => item.status === "open").length;
	}, [detail]);

	const chatProviders = useMemo(() => {
		const cloudCatalog = cloudProviders && cloudProviders.length > 0 ? cloudProviders : loadedCloudProviders;
		if (cloudCatalog.length > 0) return cloudCatalog;
		if (hostNode && providersByNode) return providersByNode.get(hostNode.info.id) ?? [];
		if (providersByNode) {
			for (const list of providersByNode.values()) {
				if (list.length > 0) return list;
			}
		}
		return [];
	}, [cloudProviders, hostNode, loadedCloudProviders, providersByNode]);

	const patchOverride = useCallback((id: string, patch: Partial<LocalBotOverride>) => {
		setOverridesByBot((prev) => ({
			...prev,
			[id]: { ...(prev[id] ?? {}), ...patch },
		}));
	}, []);

	const handlePauseBot = useCallback(async () => {
		if (!bot) return;
		const res = onPauseBot ? await onPauseBot(bot.id) : api ? await api.pauseBot(bot.id) : undefined;
		if (res && typeof res === "object" && "drainStatus" in res) {
			patchOverride(bot.id, { paused: true, botEpoch: res.botEpoch, pauseStatus: res.drainStatus });
		} else {
			patchOverride(bot.id, { paused: true });
		}
		return res;
	}, [api, bot, onPauseBot, patchOverride]);

	const handleResumeBot = useCallback(async () => {
		if (!bot) return;
		const res = onResumeBot ? await onResumeBot(bot.id) : api ? await api.resumeBot(bot.id) : undefined;
		if (res && typeof res === "object" && "botEpoch" in res) {
			patchOverride(bot.id, { paused: false, botEpoch: res.botEpoch, pauseStatus: null });
		} else {
			patchOverride(bot.id, { paused: false, pauseStatus: null });
		}
		return res;
	}, [api, bot, onResumeBot, patchOverride]);

	const handleRefreshPauseStatus = useCallback(async () => {
		if (!bot) return null;
		const next = onRefreshPauseStatus ? await onRefreshPauseStatus(bot.id) : api ? await api.botPauseStatus(bot.id) : null;
		if (next) {
			patchOverride(bot.id, { paused: next.paused, botEpoch: next.botEpoch, pauseStatus: next });
		}
		return next;
	}, [api, bot, onRefreshPauseStatus, patchOverride]);

	const handleGrantProject = useCallback(
		async (projectId: string) => {
			if (!bot) return;
			if (onGrantProject) {
				await onGrantProject(bot.id, projectId);
				if (!effectiveProjectIds.includes(projectId)) {
					patchOverride(bot.id, { projectIds: [...effectiveProjectIds, projectId] });
				}
			} else if (api) {
				const res = await api.grantBotProject(bot.id, projectId);
				patchOverride(bot.id, { projectIds: res.projectIds });
			}
		},
		[api, bot, effectiveProjectIds, onGrantProject, patchOverride],
	);

	const handleRevokeProject = useCallback(
		async (projectId: string) => {
			if (!bot) return;
			if (onRevokeProject) {
				await onRevokeProject(bot.id, projectId);
				patchOverride(bot.id, { projectIds: effectiveProjectIds.filter((id) => id !== projectId) });
			} else if (api) {
				const res = await api.revokeBotProject(bot.id, projectId);
				patchOverride(bot.id, { projectIds: res.projectIds });
			}
		},
		[api, bot, effectiveProjectIds, onRevokeProject, patchOverride],
	);

	const handleConversationCreated = useCallback(
		(conv: CloudConversationSummary) => {
			if (!bot) return;
			const summary: BotConversationSummary = {
				id: conv.id,
				sessionId: conv.sessionId,
				name: conv.name,
				lifecycleState: conv.lifecycleState,
				status: conv.status,
				projectId: conv.projectId ?? null,
				ownerKind: conv.ownerKind ?? "bot_persistent",
				botId: conv.botId ?? bot.id,
				createdAt: conv.createdAt,
				updatedAt: conv.updatedAt,
				lastTurnAt: conv.lastTurnAt ?? null,
				lastError: conv.lastError ?? null,
			};
			patchOverride(bot.id, {
				conversations: [summary, ...effectiveConversations.filter((c) => c.id !== conv.id)],
			});
		},
		[bot, effectiveConversations, patchOverride],
	);

	const errorIsCloudRequired = error?.trim() === "bots_cloud_required";
	const isCloudUnavailable = Boolean(cloudUnavailable || errorIsCloudRequired);
	const unavailableMessage = cloudUnavailableMessage?.trim() || CLOUD_BOTS_UNAVAILABLE_MESSAGE;
	const visibleError = errorIsCloudRequired ? null : error;

	const errorBar = visibleError && (
		<div className="shrink-0 border-b border-line bg-red-soft px-4 py-2 text-meta text-red" role="alert" data-bots-error="">
			<div className="mx-auto flex max-w-[820px] items-center justify-between gap-2">
				<span>{visibleError}</span>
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
				<header
					className={cx("flex h-11 shrink-0 items-center gap-2 border-b border-line pr-3", topBar.className ?? "pl-4")}
					data-bots-top-strip=""
					{...topBar.attrs}
				>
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
						<div className="max-w-[440px] space-y-3 text-center" data-bots-cloud-unavailable={isCloudUnavailable ? "" : undefined}>
							<div className="flex justify-center">
								<KubaiBotsEmptyHero size={44} />
							</div>
							{isCloudUnavailable ? (
								<>
									<h2 className="text-heading font-semibold text-ink">Cloud Bots require a Cloud server</h2>
									<p id={unavailableReasonId} className="text-talk text-muted">
										{unavailableMessage}
									</p>
									<div className="pt-1">
										<Button
											type="button"
											size="md"
											disabled
											title={unavailableMessage}
											aria-describedby={unavailableReasonId}
											data-empty-new-bot=""
										>
											<Plus {...uiIcon(14)} />
											<span>New bot</span>
										</Button>
									</div>
								</>
							) : (
								<>
									<h2 className="text-heading font-semibold text-ink">
										{bots.length === 0 ? "Create your first Bot" : "Select a Bot"}
									</h2>
									<p className="text-talk text-muted">
										Cloud Bots with a bounded <code className="code-chip">SOUL.md</code> persona, IAM presets, schedules, ingest-filtered
										webhooks, and direct Cloud conversations.
									</p>
									<div className="pt-1">
										<Button type="button" size="md" onClick={() => setCreateOpen(true)} data-empty-new-bot="">
											<Plus {...uiIcon(14)} />
											<span>New bot</span>
										</Button>
									</div>
								</>
							)}
						</div>
					)}
				</div>
				<NewBotDialog
					open={createOpen}
					nodes={nodes}
					{...(projects ? { projects } : {})}
					cloudUnavailable={isCloudUnavailable}
					{...(isCloudUnavailable ? { cloudUnavailableMessage: unavailableMessage } : {})}
					onOpenChange={setCreateOpen}
					onCreate={onCreateBot}
				/>
			</div>
		);
	}

	const paused = isBotPaused(bot);
	const preset = resolveBotPreset(bot);

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--ws-inset,var(--color-page))] text-ink" data-bots-canvas="" data-bot-id={bot.id}>
			{/* 44px calm top strip with Bot name, @slug, Cloud status, IAM preset pill, and 4 borderless tabs */}
			<header
				className={cx(
					"flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line bg-[var(--ws-inset,var(--color-page))] pr-3",
					topBar.className ?? "pl-4",
				)}
				data-bots-top-strip=""
				{...topBar.attrs}
			>
				<div className="flex min-w-0 items-center gap-2">
					<ShowSidebarButton />
					<h1 className="min-w-0 truncate text-ui font-semibold text-ink" data-bot-title="">
						{sanitize(bot.name)}
					</h1>

					<span className="shrink-0 font-mono text-meta text-subtle" data-bot-slug-badge="">
						@{sanitize(bot.slug)}
					</span>

					<span className="mx-0.5 h-3.5 w-px shrink-0 bg-line" aria-hidden="true" />

					{/* Cloud Bot Active / Paused status pill */}
					<span
						className={cx(
							"inline-flex h-5 shrink-0 items-center gap-1.5 rounded-xs px-1.5 text-meta font-medium",
							paused ? "bg-yellow-soft text-yellow" : "bg-green-soft text-green",
						)}
						data-bot-status-badge=""
					>
						<span className={cx("size-1.5 rounded-full", paused ? "bg-yellow-glyph" : "bg-green-glyph")} aria-hidden="true" />
						<span>{paused ? "Paused" : "Active"}</span>
					</span>

					{/* IAM Preset pill */}
					<span
						className="inline-flex h-5 shrink-0 items-center gap-1 rounded-xs bg-soft px-1.5 text-meta font-medium text-muted"
						data-bot-preset-badge={preset}
					>
						<Shield {...uiIcon(14)} />
						<span>{BOT_PRESET_LABEL[preset]}</span>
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
					cloudClient={resolvedCloudClient}
					conversations={effectiveConversations}
					selectedConversationId={activeConvId}
					onSelectConversation={handleSelectConv}
					onConversationCreated={handleConversationCreated}
					{...(projects ? { projects } : {})}
					grantedProjectIds={effectiveProjectIds}
					sseSupported={sseSupported}
					hostNode={hostNode}
					providers={chatProviders}
					clientRole={hostNode && clientRoleOf ? clientRoleOf(hostNode.info.id) : undefined}
					availableCommands={hostNode && resolveCommands ? resolveCommands(hostNode.info.id, undefined) : undefined}
					onConnectProvider={onConnectProvider ? (providerId) => onConnectProvider(hostNode?.info.id ?? "cloud", providerId) : undefined}
					onSpawnChat={
						onSpawnBotChat ? (input) => onSpawnBotChat(hostNode?.info.id ?? "cloud", bot.id, input) : undefined
					}
				/>
			)}

			{activeTab === "overview" && (
				<BotOverviewTab
					bot={bot}
					nodes={nodes}
					{...(projects ? { projects } : {})}
					grantedProjectIds={effectiveProjectIds}
					pauseStatus={effectivePauseStatus}
					conversations={effectiveConversations}
					runs={detail?.runs ?? []}
					needs={detail?.needs ?? []}
					automations={detail?.automations ?? []}
					onOpenConversation={handleOpenConversation}
					onOpenChat={handleOpenChat}
					onTriggerRun={onTriggerRun ? (input) => onTriggerRun(bot.id, input) : undefined}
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
					{...(projects ? { projects } : {})}
					onOpenConversation={handleOpenConversation}
					onCreateAutomation={(input) => onCreateAutomation(bot.id, input)}
					onUpdateAutomation={(autoId, input) => onUpdateAutomation(bot.id, autoId, input)}
					onDeleteAutomation={(autoId) => onDeleteAutomation(bot.id, autoId)}
					onTriggerRun={onTriggerRun ? (input) => onTriggerRun(bot.id, input) : undefined}
					onCreateWebhook={(input) => onCreateWebhook(bot.id, input)}
					onUpdateWebhook={(hookId, input) => onUpdateWebhook(bot.id, hookId, input)}
					onDeleteWebhook={(hookId) => onDeleteWebhook(bot.id, hookId)}
					onRotateWebhook={(hookId) => onRotateWebhook(bot.id, hookId)}
					onLoadDeliveries={(hookId) => onLoadDeliveries(bot.id, hookId)}
					onUpdateBot={(input) => onUpdateBot(bot.id, input)}
				/>
			)}

			{activeTab === "identity" && (
				<BotIdentityTab
					key={bot.id}
					bot={bot}
					pauseStatus={effectivePauseStatus}
					slugs={detail?.slugs}
					{...(projects ? { projects } : {})}
					grantedProjectIds={effectiveProjectIds}
					nodes={nodeNames}
					onUpdateBot={(input) => onUpdateBot(bot.id, input)}
					onPauseBot={onPauseBot || api ? handlePauseBot : undefined}
					onResumeBot={onResumeBot || api ? handleResumeBot : undefined}
					onRefreshPauseStatus={onRefreshPauseStatus || api ? handleRefreshPauseStatus : undefined}
					onGrantProject={onGrantProject || api ? handleGrantProject : undefined}
					onRevokeProject={onRevokeProject || api ? handleRevokeProject : undefined}
					onDeleteBot={() => onDeleteBot(bot.id)}
					{...(onSelectChatroom ? { onSelectChatroom } : {})}
				/>
			)}
		</div>
	);
}
