import { ArrowLeft, PanelRight, Plus, SquarePen } from "lucide-react";
import { type MutableRefObject, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentFaceProps } from "../../components/AgentFace";
import { uiIcon } from "../../components/icons";
import { KubaiBotsEmptyHero } from "../../components/KubaiIcons";
import { cn } from "../../components/ui";
import { Button, IconButton } from "../../components/ui/button";
import { PaneHeader } from "../../components/ui/pane-header";
import { Sheet, SheetContent, SheetTitle } from "../../components/ui/sheet";
import { StatusDot, StatusLabel } from "../../components/ui/status";
import {
	ApiContext,
	ApiError,
	type AttentionItemDetailResponse,
	type BotConversationSummary,
	type BotItemDetail,
	type BotItemDetailResponse,
	type BotPauseActionResult,
	type BotPauseDrainStatus,
	type BotResumeActionResult,
	type BotWebhookSecretResponse,
	type CloudBotRecord,
	type CloudBotWebhookDelivery,
	type CreateBotAutomationRequest,
	type CreateBotItemRequest,
	type CreateBotRequest,
	type CreateBotWebhookRequest,
	type LogicalProject,
	type UpdateBotAutomationRequest,
	type UpdateBotItemRequest,
	type UpdateBotRequest,
	type UpdateBotWebhookRequest,
} from "../../lib/api";
import type { BotItemsFeed } from "../../pages/workspace/useBotItems";
import { CloudApiClient, type CloudConversationSummary } from "../../lib/cloud";
import { CLOUD_BOTS_UNAVAILABLE_MESSAGE } from "../../lib/relay";
import { useElementWidth } from "../../trace/parts";
import { needYou } from "../chrome/ActivityRail";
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
	type AttentionResolveAction,
	type AttentionResolveRequest,
	type AttentionUpdated,
	type BotNeedRecord,
	type BotRunTriggerKind,
	type ClientRole,
	type ServiceTier,
	type StopTaskTarget,
	sanitize,
} from "../contract";
import type { PageCommands } from "../keys";
import { liveAgentsFromNodes } from "../../rich/LiveLinks";
import { BotBoard } from "./bots/BotBoard";
import { type BotChatSpawnInput, BotChatTab } from "./bots/BotChatTab";
import { BotConversationSwitcher } from "./bots/BotConversationSwitcher";
import { BotHomePane } from "./bots/BotHomePane";
import { BotItemDrawer } from "./bots/BotItemDrawer";
import { BotSettingsDrawer } from "./bots/BotSettingsDrawer";
import { BotSidebarTree } from "./bots/BotSidebarTree";
import {
	agentsOfConversation,
	askingItemNosOf,
	type BotAttentionFeed,
	type BotNeedItem,
	type BotSettingsTarget,
	botFaceSlots,
	controlledAgents,
	isWorkingConversation,
	type NeedResolvePayload,
	normalizeNeed,
	resolveHomeConversation,
	selectBotActivity,
	selectBotNeeds,
} from "./bots/botActivity";
import { NewBotDialog } from "./bots/NewBotDialog";
import { BOT_PRESET_LABEL, type BotDetailData, errorText, isBotPaused, resolveBotPreset, type WebhookDeliveriesMap } from "./bots/types";
import type { HarnessModelProvider } from "./modelPreferences";
import { SidebarSearch } from "./SidebarSearch";
import { SidebarHeader, useSidebarSearch } from "./sidebarShared";
import { WorkingRing } from "./status";

export type { BotChatSpawnInput } from "./bots/BotChatTab";
export { NewBotDialog } from "./bots/NewBotDialog";
export type { BotDetailData, BotViewRecord, WebhookDeliveriesMap } from "./bots/types";

/** The chat column of 760 px, 20 px on each side of it, and Bot Home of 312 px. */
export const BOT_HOME_DOCK_MIN_WIDTH = 1112;

/** Four columns of the Bot Board need at least 720 px of canvas. */
export const BOT_BOARD_MIN_WIDTH = 720;

const NO_CONVERSATIONS: readonly BotConversationSummary[] = [];
const NO_BOTS: readonly string[] = [];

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
	/** The live feed of what waits for the owner; the counts come from it as soon as it is ready. */
	attention?: BotAttentionFeed;
	/** Known conversations of all Bots. */
	conversations?: readonly BotConversationSummary[];
	homeConversationIds?: ReadonlyMap<string, string>;
	selectedConversationId?: string;
	draftIntent?: "home" | "new";
	/** Bots that the owner unfolded, kept per device. The selected one is open anyway. */
	expandedBots?: readonly string[];
	onExpandedBotsChange?: (botIds: string[]) => void;
	telemetrySource?: AgentFaceProps["telemetrySource"];
	onSelectBot: (botId: string) => void;
	onOpenHomeChat?: (botId: string) => void;
	onSelectConversation?: (botId: string, convId: string) => void;
	onOpenAgent?: (nodeId: string, agentId: string) => void;
	onOpenSwitcher?: (botId: string) => void;
	onCreateBot: (input: CreateBotRequest) => Promise<void>;
	commands?: MutableRefObject<PageCommands>;
}

export function BotsSidebar({
	bots,
	nodes,
	projects,
	selectedBotId,
	loading = false,
	cloudUnavailable = false,
	cloudUnavailableMessage,
	attention,
	conversations = NO_CONVERSATIONS,
	homeConversationIds,
	selectedConversationId,
	draftIntent,
	expandedBots,
	onExpandedBotsChange,
	telemetrySource,
	onSelectBot,
	onOpenHomeChat,
	onSelectConversation,
	onOpenAgent,
	onOpenSwitcher,
	onCreateBot,
	commands,
}: BotsSidebarProps) {
	const { query, setQuery, open: searchOpen, setOpen: setSearchOpen, inputRef: searchField } = useSidebarSearch(commands);
	const [createOpen, setCreateOpen] = useState(false);
	const listRef = useRef<HTMLDivElement>(null);
	const unavailableReasonId = useId();
	const unavailableMessage = cloudUnavailableMessage?.trim() || CLOUD_BOTS_UNAVAILABLE_MESSAGE;
	const agents = useMemo(() => controlledAgents(nodes ?? []), [nodes]);
	const slots = useMemo(() => botFaceSlots(bots), [bots]);
	const [ownExpanded, setOwnExpanded] = useState<readonly string[]>(NO_BOTS);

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
				onArrowDown={() => listRef.current?.querySelector<HTMLElement>("[data-sidebar-row]")?.focus()}
				placeholder="Filter bots…"
				ariaLabel="Search bots"
				inputAttrs={{ "data-bots-search": "", "data-rail-filter": "" }}
			/>

			<div className="shrink-0 space-y-1.5 px-2 pb-2">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={cloudUnavailable}
					title={cloudUnavailable ? unavailableMessage : undefined}
					aria-describedby={cloudUnavailable ? unavailableReasonId : undefined}
					onClick={() => {
						if (!cloudUnavailable) setCreateOpen(true);
					}}
					data-new-bot=""
					className="group w-full justify-start gap-2 px-2 text-left text-ui font-medium text-ink ws-nav-row"
				>
					<Plus {...uiIcon()} className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" />
					<span className="min-w-0 flex-1 truncate">New bot</span>
				</Button>
			</div>

			<BotSidebarTree
				listRef={listRef}
				bots={filtered}
				slots={slots}
				attention={attention}
				conversations={conversations}
				agents={agents}
				homeConversationIds={homeConversationIds}
				selectedBotId={selectedBotId}
				selectedConversationId={selectedConversationId}
				draftIntent={draftIntent}
				expandedBots={expandedBots ?? ownExpanded}
				onExpandedBotsChange={onExpandedBotsChange ?? setOwnExpanded}
				telemetrySource={telemetrySource}
				onSelectBot={onSelectBot}
				onOpenHomeChat={onOpenHomeChat ?? onSelectBot}
				onSelectConversation={(botId, convId) => onSelectConversation?.(botId, convId)}
				onOpenAgent={onOpenAgent}
				onOpenSwitcher={onOpenSwitcher}
			>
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
				) : null}
			</BotSidebarTree>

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
}

const OPEN_OR_PENDING_NEED_STATES: ReadonlySet<string> = new Set(["open", "with_bot", "answered"]);

/** What was decided, newest first: from the live feed and from the detail, each item once. */
function resolvedBotNeeds(
	feed: BotAttentionFeed | undefined,
	botId: string,
	detailNeeds: readonly BotNeedRecord[],
	open: readonly BotNeedItem[],
): BotNeedItem[] {
	const byId = new Map<string, BotNeedItem>();
	for (const need of detailNeeds.map(normalizeNeed)) byId.set(need.itemId, need);
	for (const need of (feed?.items ?? []).filter((item) => item.botId === botId).map(normalizeNeed)) byId.set(need.itemId, need);
	for (const need of open) byId.delete(need.itemId);
	return [...byId.values()]
		.filter((need) => !OPEN_OR_PENDING_NEED_STATES.has(need.state))
		.sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt));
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
	/** The live feed of what waits for the owner. */
	attention?: BotAttentionFeed;
	onAttentionUpdated?: (listener: (event: AttentionUpdated) => void) => () => void;
	onAttentionReconnect?: (listener: () => void) => () => void;
	onResolveAttention?: (itemId: string, req: AttentionResolveRequest) => Promise<unknown>;
	onGetAttention?: (itemId: string) => Promise<AttentionItemDetailResponse>;
	/** The live list of this Bot's items. */
	items?: BotItemsFeed;
	onLoadItem?: (botId: string, no: number) => Promise<BotItemDetailResponse>;
	onCreateItem?: (botId: string, input: CreateBotItemRequest) => Promise<BotItemDetail>;
	onUpdateItem?: (botId: string, no: number, input: UpdateBotItemRequest) => Promise<BotItemDetail>;
	onDeleteItem?: (botId: string, no: number) => Promise<void>;
	/** Known conversations of this Bot; those of its detail when left out. */
	conversations?: readonly BotConversationSummary[];
	homeConversationId?: string;
	/** The open conversation, or none for a draft. */
	selectedConversationId?: string;
	/** What the draft becomes with its first message. */
	draftIntent?: "home" | "new";
	/** Without a conversation it opens a new draft. */
	onSelectConversation?: (botId: string, convId: string | undefined) => void;
	onConversationCreated?: (botId: string, conv: CloudConversationSummary) => void;
	onConversationUpdated?: (botId: string, conv: BotConversationSummary) => void;
	switcherOpen?: boolean;
	onSwitcherOpenChange?: (open: boolean) => void;
	/** Whether the four-column Board replaces the chat (when canvas width >= 720 px). */
	boardOpen?: boolean;
	onBoardOpenChange?: (open: boolean) => void;
	/** Whether Bot Home stands beside the chat where there is room, as the owner chose. */
	botHomeOpen?: boolean;
	onBotHomeOpenChange?: (open: boolean) => void;
	settingsTarget?: BotSettingsTarget | null;
	onSettingsTargetChange?: (target: BotSettingsTarget | null) => void;
	onOpenAgent?: (nodeId: string, agentId: string) => void;
	onOpenDocument?: (docId: string) => void;
	loading?: boolean;
	error?: string | null;
	onDismissError?: () => void;
	/** True when the connected server does not support Cloud Bots (e.g. standalone `pika-server`). */
	cloudUnavailable?: boolean;
	/** Optional human-readable explanation when Cloud Bots are unavailable. */
	cloudUnavailableMessage?: string | null;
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
	/** Runs a schedule now, in a conversation of its own. */
	onRunAutomation?: (botId: string, automationId: string) => Promise<void>;
	onCreateWebhook: (botId: string, input: CreateBotWebhookRequest) => Promise<BotWebhookSecretResponse>;
	onUpdateWebhook: (botId: string, hookId: string, input: UpdateBotWebhookRequest) => Promise<void>;
	onDeleteWebhook: (botId: string, hookId: string) => Promise<void>;
	onRotateWebhook: (botId: string, hookId: string) => Promise<BotWebhookSecretResponse>;
	onLoadDeliveries: (botId: string, hookId: string) => Promise<readonly CloudBotWebhookDelivery[]>;
	onResolveNeed: (botId: string, itemId: string, action: AttentionResolveAction, payload?: NeedResolvePayload) => Promise<void>;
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
	attention,
	onAttentionUpdated,
	onAttentionReconnect,
	onResolveAttention,
	onGetAttention,
	items,
	onLoadItem,
	onCreateItem,
	onUpdateItem,
	onDeleteItem,
	conversations: knownConversations,
	homeConversationId,
	selectedConversationId,
	draftIntent = "home",
	onSelectConversation,
	onConversationCreated,
	onConversationUpdated,
	switcherOpen,
	onSwitcherOpenChange,
	boardOpen: controlledBoardOpen,
	onBoardOpenChange,
	botHomeOpen,
	onBotHomeOpenChange,
	settingsTarget,
	onSettingsTargetChange,
	onOpenAgent,
	onOpenDocument,
	loading = false,
	error,
	onDismissError,
	cloudUnavailable = false,
	cloudUnavailableMessage,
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
	onRunAutomation,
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
	const [overridesByBot, setOverridesByBot] = useState<Record<string, LocalBotOverride>>({});
	const [loadedCloudProviders, setLoadedCloudProviders] = useState<readonly HarnessModelProvider[]>([]);
	const [canvasElement, setCanvasElement] = useState<HTMLElement | null>(null);
	// Without a layout engine the width is 0, and the pane stands in its dock.
	const width = useElementWidth(canvasElement, BOT_HOME_DOCK_MIN_WIDTH, BOT_HOME_DOCK_MIN_WIDTH);
	const docked = width >= BOT_HOME_DOCK_MIN_WIDTH;
	const canOpenBoard = width >= BOT_BOARD_MIN_WIDTH;
	const [ownHomeOpen, setOwnHomeOpen] = useState(true);
	const [ownSwitcherOpen, setOwnSwitcherOpen] = useState(false);
	const [ownSettings, setOwnSettings] = useState<BotSettingsTarget | null>(null);
	/** The Sheet of a narrow canvas. It is no choice for the dock, so it is never kept. */
	const [sheetFor, setSheetFor] = useState<string>();
	/** Uncontrolled fallback when the caller does not own `boardOpen`. */
	const [ownBoardFor, setOwnBoardFor] = useState<string>();
	const [openItemFor, setOpenItemFor] = useState<
		{ botId: string; mode: "view"; no: number } | { botId: string; mode: "create"; key: number } | null
	>(null);
	const createKeyRef = useRef(0);
	const boardOpenerRef = useRef<HTMLElement | null>(null);
	const savedChatScrollRef = useRef<{ top: number; atBottom: boolean } | null>(null);
	const drawerOpenerRef = useRef<HTMLElement | null>(null);
	const wasBoardOpenRef = useRef(false);
	const wasDrawerOpenRef = useRef(false);
	const [actionError, setActionError] = useState<string | null>(null);

	// Load `/api/v1/cloud/models` when the caller did not supply `cloudProviders`.
	useEffect(() => {
		if (cloudProviders !== undefined || !resolvedCloudClient) return;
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
	}, [cloudProviders, resolvedCloudClient]);

	const rawBot = detail?.bot ?? null;
	const botId = rawBot?.id;

	const settings = settingsTarget === undefined ? ownSettings : settingsTarget;
	const requestedBoardOpen = Boolean(botId) && (controlledBoardOpen ?? ownBoardFor === botId);
	const boardOpen = canOpenBoard && requestedBoardOpen;
	const activeItemDrawer = botId && openItemFor && openItemFor.botId === botId ? openItemFor : null;

	const closeBoard = useCallback(() => {
		if (onBoardOpenChange) onBoardOpenChange(false);
		else setOwnBoardFor(undefined);
	}, [onBoardOpenChange]);

	// Switching Bots clears uncontrolled board state and per-bot scroll/focus anchors.
	// biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset when switching Bots.
	useEffect(() => {
		setOwnBoardFor(undefined);
		savedChatScrollRef.current = null;
		boardOpenerRef.current = null;
		drawerOpenerRef.current = null;
	}, [botId]);

	// Leaving the Board restores the chat's reading place and returns focus to the button that opened it.
	useLayoutEffect(() => {
		const wasOpen = wasBoardOpenRef.current;
		wasBoardOpenRef.current = boardOpen;
		if (!wasOpen || boardOpen) return;
		const saved = savedChatScrollRef.current;
		savedChatScrollRef.current = null;
		if (saved !== null) {
			const scroller = canvasElement?.querySelector<HTMLElement>("[data-bot-chat-transcript]");
			if (scroller) {
				scroller.scrollTop = saved.atBottom ? Math.max(0, scroller.scrollHeight - scroller.clientHeight) : saved.top;
			}
		}
		const opener = boardOpenerRef.current;
		boardOpenerRef.current = null;
		const target =
			(opener?.isConnected ? opener : null) ??
			canvasElement?.querySelector<HTMLElement>("[data-bot-home-open-board]") ??
			canvasElement?.querySelector<HTMLElement>("[data-bot-home-toggle]") ??
			null;
		if (target?.isConnected) target.focus({ preventScroll: true });
	}, [boardOpen, canvasElement]);

	// Escape leaves the Board when no drawer, dialog or menu stands over it.
	useEffect(() => {
		if (!boardOpen || activeItemDrawer || settings || createOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="drawer-content"]')) return;
			event.preventDefault();
			event.stopPropagation();
			closeBoard();
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [activeItemDrawer, boardOpen, closeBoard, createOpen, settings]);

	const resolveDrawerFinalFocus = useCallback((): HTMLElement | null => {
		const opener = drawerOpenerRef.current;
		if (opener?.isConnected) return opener;
		if (boardOpen) return canvasElement?.querySelector<HTMLElement>("[data-bot-board]") ?? null;
		return canvasElement?.querySelector<HTMLElement>("[data-bot-home-toggle]") ?? null;
	}, [boardOpen, canvasElement]);

	// After the item drawer closes, return focus to the card or button that opened it.
	useLayoutEffect(() => {
		const wasOpen = wasDrawerOpenRef.current;
		wasDrawerOpenRef.current = Boolean(activeItemDrawer);
		if (!wasOpen || activeItemDrawer) return;
		const target = resolveDrawerFinalFocus();
		drawerOpenerRef.current = null;
		if (target?.isConnected && document.activeElement !== target) {
			target.focus({ preventScroll: true });
		}
	}, [activeItemDrawer, resolveDrawerFinalFocus]);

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
	const conversations = knownConversations ?? detail?.conversations ?? NO_CONVERSATIONS;
	const automations = detail?.automations;
	const hostNode = useMemo(() => (bot?.hostNodeId ? nodes.find((n) => n.info.id === bot.hostNodeId) : undefined), [bot?.hostNodeId, nodes]);
	const nodeNames = useMemo(() => nodes.map((n) => ({ id: n.info.id, name: n.info.name })), [nodes]);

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

	// A caller that does the work also keeps the state. Only what this canvas asks the server itself is remembered here.
	const handlePauseBot = useCallback(async () => {
		if (!bot) return;
		if (onPauseBot) return onPauseBot(bot.id);
		if (!api) return;
		const res = await api.pauseBot(bot.id);
		patchOverride(bot.id, { paused: true, botEpoch: res.botEpoch, pauseStatus: res.drainStatus });
		return res;
	}, [api, bot, onPauseBot, patchOverride]);

	const handleResumeBot = useCallback(async () => {
		if (!bot) return;
		if (onResumeBot) return onResumeBot(bot.id);
		if (!api) return;
		const res = await api.resumeBot(bot.id);
		patchOverride(bot.id, { paused: false, botEpoch: res.botEpoch, pauseStatus: null });
		return res;
	}, [api, bot, onResumeBot, patchOverride]);

	const handleRefreshPauseStatus = useCallback(async () => {
		if (!bot) return null;
		if (onRefreshPauseStatus) return onRefreshPauseStatus(bot.id);
		if (!api) return null;
		const next = await api.botPauseStatus(bot.id);
		patchOverride(bot.id, { paused: next.paused, botEpoch: next.botEpoch, pauseStatus: next });
		return next;
	}, [api, bot, onRefreshPauseStatus, patchOverride]);

	const handleGrantProject = useCallback(
		async (projectId: string) => {
			if (!bot) return;
			if (onGrantProject) return onGrantProject(bot.id, projectId);
			if (!api) return;
			const res = await api.grantBotProject(bot.id, projectId);
			patchOverride(bot.id, { projectIds: res.projectIds });
		},
		[api, bot, onGrantProject, patchOverride],
	);

	const handleRevokeProject = useCallback(
		async (projectId: string) => {
			if (!bot) return;
			if (onRevokeProject) return onRevokeProject(bot.id, projectId);
			if (!api) return;
			const res = await api.revokeBotProject(bot.id, projectId);
			patchOverride(bot.id, { projectIds: res.projectIds });
		},
		[api, bot, onRevokeProject, patchOverride],
	);

	const handleLoadItem = useCallback(
		async (targetBotId: string, no: number): Promise<BotItemDetailResponse> => {
			if (onLoadItem) return onLoadItem(targetBotId, no);
			if (!api) throw new Error("Items API is unavailable.");
			return api.botItem(targetBotId, no);
		},
		[api, onLoadItem],
	);

	const handleCreateItem = useCallback(
		async (targetBotId: string, input: CreateBotItemRequest): Promise<BotItemDetail> => {
			if (onCreateItem) return onCreateItem(targetBotId, input);
			if (!api) throw new Error("Items API is unavailable.");
			const created = await api.createBotItem(targetBotId, input);
			void items?.refresh();
			return created;
		},
		[api, items, onCreateItem],
	);

	const handleUpdateItem = useCallback(
		async (targetBotId: string, no: number, input: UpdateBotItemRequest): Promise<BotItemDetail> => {
			if (onUpdateItem) return onUpdateItem(targetBotId, no, input);
			if (!api) throw new Error("Items API is unavailable.");
			const updated = await api.updateBotItem(targetBotId, no, input);
			void items?.refresh();
			return updated;
		},
		[api, items, onUpdateItem],
	);

	const handleDeleteItem = useCallback(
		async (targetBotId: string, no: number): Promise<void> => {
			if (onDeleteItem) {
				await onDeleteItem(targetBotId, no);
				return;
			}
			if (!api) throw new Error("Items API is unavailable.");
			try {
				await api.deleteBotItem(targetBotId, no);
			} catch (failure) {
				if (!(failure instanceof ApiError && failure.status === 404)) throw failure;
			}
			void items?.refresh();
		},
		[api, items, onDeleteItem],
	);

	const agents = useMemo(() => controlledAgents(nodes).filter((entry) => entry.botId === botId), [botId, nodes]);
	const liveAgents = useMemo(() => liveAgentsFromNodes(nodes), [nodes]);
	const slots = useMemo(() => botFaceSlots(bots), [bots]);
	const activity = useMemo(() => bot && selectBotActivity(bot, conversations, agents), [agents, bot, conversations]);
	// The row of the list has the count of the server that the sidebar shows.
	const counted = bots.find((item) => item.id === botId) ?? bot;
	const needs = useMemo(() => counted && selectBotNeeds(attention, counted, detail?.needs), [attention, counted, detail?.needs]);
	const resolvedNeeds = useMemo(
		() => (botId && needs ? resolvedBotNeeds(attention, botId, detail?.needs ?? [], needs.items) : []),
		[attention, botId, detail?.needs, needs],
	);

	const errorIsCloudRequired = error?.trim() === "bots_cloud_required";
	const isCloudUnavailable = Boolean(cloudUnavailable || errorIsCloudRequired);
	const unavailableMessage = cloudUnavailableMessage?.trim() || CLOUD_BOTS_UNAVAILABLE_MESSAGE;
	const visibleError = errorIsCloudRequired ? null : (error ?? actionError);

	const errorBar = visibleError && (
		<div className="shrink-0 border-b border-line bg-red-soft px-4 py-2 text-meta text-red" role="alert" data-bots-error="">
			<div className="mx-auto flex max-w-[820px] items-center justify-between gap-2">
				<span>{visibleError}</span>
				{(onDismissError || actionError) && (
					<Button
						type="button"
						variant="ghost"
						size="xs"
						onClick={() => {
							setActionError(null);
							if (error) onDismissError?.();
						}}
						className="text-red"
					>
						Dismiss
					</Button>
				)}
			</div>
		</div>
	);

	if (!bot || !activity || !needs) {
		return (
			<div className="flex min-h-0 flex-1 flex-col bg-page text-ink" data-bots-canvas="">
				<PaneHeader
					className={cn(topBar.className ?? "pl-4", "pr-3")}
					data-bots-top-strip=""
					{...topBar.attrs}
					leading={<ShowSidebarButton />}
					title="Bots"
				/>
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
									<h2 className="text-heading font-semibold text-ink">{bots.length === 0 ? "Create your first Bot" : "Select a Bot"}</h2>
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

	const homeId = homeConversationId ?? resolveHomeConversation(bot.id, conversations)?.id;
	const selected = conversations.find((conv) => conv.id === selectedConversationId);
	const working =
		(selected !== undefined && isWorkingConversation(selected)) || agentsOfConversation(agents, selectedConversationId).length > 0;
	const chatOpen = switcherOpen ?? ownSwitcherOpen;
	const setChatOpen = onSwitcherOpenChange ?? setOwnSwitcherOpen;
	const sheetOpen = !docked && !boardOpen && sheetFor === bot.id;
	const homeOpen = docked ? (botHomeOpen ?? ownHomeOpen) : sheetOpen;
	const closeSheet = () => setSheetFor(undefined);
	const openBoard = () => {
		boardOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const scroller = canvasElement?.querySelector<HTMLElement>("[data-bot-chat-transcript]");
		if (scroller && scroller.clientHeight > 0) {
			savedChatScrollRef.current = {
				top: scroller.scrollTop,
				atBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 4,
			};
		}
		closeSheet();
		if (onBoardOpenChange) onBoardOpenChange(true);
		else setOwnBoardFor(bot.id);
	};
	const toggleHome = () => {
		if (docked) (onBotHomeOpenChange ?? setOwnHomeOpen)(!homeOpen);
		else setSheetFor(sheetOpen ? undefined : bot.id);
	};
	const openSettings = (target: BotSettingsTarget | null) => {
		closeSheet();
		(onSettingsTargetChange ?? setOwnSettings)(target);
	};
	const openConversation = (convId: string | undefined) => {
		closeSheet();
		closeBoard();
		onSelectConversation?.(bot.id, convId);
	};
	const openAgent = onOpenAgent
		? (nodeId: string, agentId: string) => {
				closeSheet();
				onOpenAgent(nodeId, agentId);
			}
		: undefined;
	const canResume = Boolean(onResumeBot || api);
	const canPause = Boolean(onPauseBot || api);
	const resume = () => {
		setActionError(null);
		void handleResumeBot().catch((failure: unknown) => setActionError(errorText(failure)));
	};

	const openItemNo = activeItemDrawer?.mode === "view" ? activeItemDrawer.no : null;
	const creatingItem = activeItemDrawer?.mode === "create";
	const createItemKey = activeItemDrawer?.mode === "create" ? activeItemDrawer.key : 0;
	const openItemSummary =
		openItemNo !== null
			? (items?.items.find((item) => item.no === openItemNo) ?? items?.closed.find((item) => item.no === openItemNo))
			: undefined;
	const openItem = (no: number) => {
		drawerOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		closeSheet();
		setOpenItemFor({ botId: bot.id, mode: "view", no });
	};
	const openNewItem = () => {
		drawerOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		closeSheet();
		createKeyRef.current += 1;
		setOpenItemFor({ botId: bot.id, mode: "create", key: createKeyRef.current });
	};

	const askingItemNos = askingItemNosOf(needs.items);

	const home = (
		<BotHomePane
			key={bot.id}
			bot={bot}
			slotIndex={slots.get(bot.id) ?? 0}
			activity={activity}
			needs={needs}
			resolvedNeeds={resolvedNeeds}
			{...(attention ? { onRetryNeeds: () => void attention.refresh() } : {})}
			{...(items ? { items } : {})}
			askingItemNos={askingItemNos}
			onOpenItem={openItem}
			onNewItem={openNewItem}
			{...(canOpenBoard ? { onOpenBoard: openBoard } : {})}
			conversations={conversations}
			runs={detail?.runs ?? []}
			automations={automations ?? []}
			webhooks={detail?.webhooks ?? []}
			{...(projects ? { projects } : {})}
			projectIds={effectiveProjectIds}
			pauseStatus={effectivePauseStatus}
			nodes={nodes}
			onOpenConversation={openConversation}
			onOpenAgent={(nodeId, agentId) => openAgent?.(nodeId, agentId)}
			{...(onOpenDocument ? { onOpenDocument } : {})}
			onResolveNeed={(itemId, action, payload) => onResolveNeed(bot.id, itemId, action, payload)}
			{...(attention?.forget ? { onForgetNeed: attention.forget } : {})}
			{...(onRunAutomation ? { onRunAutomation: (automationId: string) => onRunAutomation(bot.id, automationId) } : {})}
			onOpenSettings={openSettings}
			{...(canPause ? { onPause: handlePauseBot } : {})}
			{...(canResume ? { onResume: handleResumeBot } : {})}
			onDelete={() => onDeleteBot(bot.id)}
		/>
	);

	return (
		<div
			ref={setCanvasElement}
			className="flex min-h-0 min-w-0 flex-1 flex-col bg-page text-ink"
			data-face-ground="page"
			data-bots-canvas=""
			data-bot-id={bot.id}
		>
			{/* One bar over the chat and Bot Home: what is open at the left, its state and the actions at the right. */}
			<PaneHeader
				className={cn(topBar.className ?? "pl-4", "pr-3")}
				data-bots-top-strip=""
				{...topBar.attrs}
				leading={<ShowSidebarButton />}
				title={<span data-bot-title="">{sanitize(bot.name)}</span>}
				actions={
					boardOpen ? (
						<>
							<Button type="button" variant="ghost" size="sm" onClick={closeBoard} data-bot-board-back="">
								<ArrowLeft {...uiIcon(14)} />
								<span>Back to chat</span>
							</Button>
							<Button type="button" variant="secondary" size="sm" onClick={openNewItem} data-bot-board-new-item="">
								<Plus {...uiIcon(14)} />
								<span>New item</span>
							</Button>
						</>
					) : (
						<>
							{!bot.enabled ? (
								<>
									<StatusLabel tone="yellow" data-bot-state-label="disabled">
										Disabled
									</StatusLabel>
									<Button type="button" variant="ghost" size="xs" onClick={() => openSettings({ panel: "identity" })} data-bot-enable="">
										Enable in settings
									</Button>
								</>
							) : isBotPaused(bot) ? (
								<>
									<StatusLabel tone="yellow" data-bot-state-label="paused">
										Paused
									</StatusLabel>
									{canResume && (
										<Button type="button" variant="ghost" size="xs" onClick={resume} data-bot-resume="">
											Resume
										</Button>
									)}
								</>
							) : (
								working && (
									<StatusLabel
										tone="blue"
										icon={<WorkingRing size={14} />}
										className="h-6 rounded-sm bg-blue-soft px-2 max-sm:gap-0"
										data-bot-state-label="working"
									>
										{/* On a phone the ring says it, and the name of the Bot gets the room. */}
										<span className="max-sm:sr-only">Working</span>
									</StatusLabel>
								)
							)}
							<IconButton type="button" label="New chat" tooltip onClick={() => openConversation(undefined)} data-bot-new-chat="">
								<SquarePen {...uiIcon()} />
							</IconButton>
							<span className="h-4 w-px bg-line-strong" aria-hidden="true" />
							<IconButton
								type="button"
								label={!homeOpen && needs.count > 0 ? `Bot Home, ${needYou(needs.count)}` : "Bot Home"}
								tooltip="Bot Home"
								aria-expanded={homeOpen}
								onClick={toggleHome}
								className={cn("relative", homeOpen && "bg-soft text-ink")}
								data-bot-home-toggle=""
							>
								<PanelRight {...uiIcon()} />
								{!homeOpen && needs.count > 0 && (
									<StatusDot tone="yellow" size="sm" className="absolute top-1 right-1" data-bot-home-waiting="" />
								)}
							</IconButton>
						</>
					)
				}
			>
				{boardOpen ? (
					<span className="text-meta text-muted" data-bot-board-heading="">
						Board
					</span>
				) : (
					/* On a phone the title of the conversation gives way before the name of the Bot. */
					<div className="contents max-sm:flex max-sm:min-w-0 max-sm:flex-1">
						<BotConversationSwitcher
							key={bot.id}
							conversations={conversations}
							selectedId={selectedConversationId}
							homeId={homeId}
							draftIntent={draftIntent}
							projects={projects}
							open={chatOpen}
							onOpenChange={setChatOpen}
							onSelect={openConversation}
						/>
					</div>
				)}
			</PaneHeader>

			{errorBar}

			<div className="flex min-h-0 min-w-0 flex-1">
				<div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", boardOpen && "hidden")} data-bot-chat-wrapper="">
					<BotChatTab
						key={bot.id}
						bot={bot}
						cloudClient={resolvedCloudClient}
						conversations={conversations}
						agents={agents}
						liveAgents={liveAgents}
						{...(nodes ? { nodes } : {})}
						{...(openAgent ? { onOpenAgent: openAgent } : {})}
						{...(attention ? { attention } : {})}
						{...(onAttentionUpdated ? { onAttentionUpdated } : {})}
						{...(onAttentionReconnect ? { onAttentionReconnect } : {})}
						{...(onResolveAttention ? { onResolveAttention } : {})}
						{...(onGetAttention ? { onGetAttention } : {})}
						{...(homeId ? { homeConversationId: homeId } : {})}
						draftIntent={draftIntent}
						{...(selectedConversationId ? { selectedConversationId } : {})}
						{...(onSelectConversation ? { onSelectConversation: openConversation } : {})}
						onConversationCreated={(conv) => onConversationCreated?.(bot.id, conv)}
						onConversationUpdated={(conv) => onConversationUpdated?.(bot.id, conv)}
						{...(projects ? { projects } : {})}
						grantedProjectIds={effectiveProjectIds}
						sseSupported={sseSupported}
						hostNode={hostNode}
						providers={chatProviders}
						clientRole={hostNode && clientRoleOf ? clientRoleOf(hostNode.info.id) : undefined}
						availableCommands={hostNode && resolveCommands ? resolveCommands(hostNode.info.id, undefined) : undefined}
						onConnectProvider={onConnectProvider ? (providerId) => onConnectProvider(hostNode?.info.id ?? "cloud", providerId) : undefined}
						onSpawnChat={onSpawnBotChat ? (input) => onSpawnBotChat(hostNode?.info.id ?? "cloud", bot.id, input) : undefined}
					/>
				</div>
				{boardOpen && (
					<BotBoard
						botId={bot.id}
						botName={bot.name}
						items={items}
						activity={activity}
						askingItemNos={askingItemNos}
						onOpenItem={openItem}
						onNewItem={openNewItem}
					/>
				)}
				{!boardOpen && docked && homeOpen && (
					<aside className="flex min-h-0 w-[312px] shrink-0 flex-col border-l border-line" aria-label="Bot Home" data-bot-home-dock="">
						{home}
					</aside>
				)}
			</div>

			<Sheet open={sheetOpen} onOpenChange={(open) => !open && closeSheet()}>
				<SheetContent side="right" className="w-[min(312px,100vw)]" data-face-ground="page" data-bot-home-sheet="">
					<SheetTitle className="sr-only">Bot Home</SheetTitle>
					{home}
				</SheetContent>
			</Sheet>

			<BotItemDrawer
				key={`item-${bot.id}`}
				botId={bot.id}
				botName={bot.name}
				itemNo={openItemNo}
				creating={creatingItem}
				createKey={createItemKey}
				summary={openItemSummary}
				itemsVersion={items?.version}
				loadItem={handleLoadItem}
				createItem={handleCreateItem}
				updateItem={handleUpdateItem}
				deleteItem={handleDeleteItem}
				{...(attention ? { attention } : {})}
				{...(onAttentionUpdated ? { onAttentionUpdated } : {})}
				{...(onResolveAttention ? { onResolveAttention } : {})}
				nodes={nodes}
				conversations={conversations}
				{...(openAgent ? { onOpenAgent: openAgent } : {})}
				{...(onOpenDocument ? { onOpenDocument } : {})}
				{...(onSelectConversation ? { onOpenConversation: (convId) => openConversation(convId) } : {})}
				finalFocus={false}
				onClose={() => setOpenItemFor(null)}
			/>

			<BotSettingsDrawer
				key={bot.id}
				target={settings}
				onClose={() => openSettings(null)}
				botName={bot.name}
				identity={{
					bot,
					pauseStatus: effectivePauseStatus,
					...(detail?.slugs ? { slugs: detail.slugs } : {}),
					...(projects ? { projects } : {}),
					grantedProjectIds: effectiveProjectIds,
					nodes: nodeNames,
					onUpdateBot: (input) => onUpdateBot(bot.id, input),
					...(canPause ? { onPauseBot: handlePauseBot } : {}),
					...(canResume ? { onResumeBot: handleResumeBot } : {}),
					...(onRefreshPauseStatus || api ? { onRefreshPauseStatus: handleRefreshPauseStatus } : {}),
					...(onGrantProject || api ? { onGrantProject: handleGrantProject } : {}),
					...(onRevokeProject || api ? { onRevokeProject: handleRevokeProject } : {}),
					onDeleteBot: () => onDeleteBot(bot.id),
					...(onSelectChatroom ? { onSelectChatroom } : {}),
				}}
				automations={{
					bot,
					automations: automations ?? [],
					webhooks: detail?.webhooks ?? [],
					deliveriesByWebhook,
					...(projects ? { projects } : {}),
					onOpenConversation: openConversation,
					onCreateAutomation: (input) => onCreateAutomation(bot.id, input),
					onUpdateAutomation: (autoId, input) => onUpdateAutomation(bot.id, autoId, input),
					onDeleteAutomation: (autoId) => onDeleteAutomation(bot.id, autoId),
					...(onTriggerRun ? { onTriggerRun: (input) => onTriggerRun(bot.id, input) } : {}),
					onCreateWebhook: (input) => onCreateWebhook(bot.id, input),
					onUpdateWebhook: (hookId, input) => onUpdateWebhook(bot.id, hookId, input),
					onDeleteWebhook: (hookId) => onDeleteWebhook(bot.id, hookId),
					onRotateWebhook: (hookId) => onRotateWebhook(bot.id, hookId),
					onLoadDeliveries: (hookId) => onLoadDeliveries(bot.id, hookId),
					onUpdateBot: (input) => onUpdateBot(bot.id, input),
				}}
			/>
		</div>
	);
}
