import { AppWindow, ArrowUp, Bookmark, Ellipsis, Globe, Pin, Plug, Search, Square, SquarePen } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { KubaiConversationHero } from "../../components/KubaiIcons";
import { BUTTON, Callout, cx } from "../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../components/ui-shadcn/dropdown-menu";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import { copyText } from "../../lib/clipboard";
import { BAR_BUTTON } from "../chrome/Chrome";
import { isMenuKey, menuAtPointer, menuBelow, useMenu, type MenuAnchor, type MenuEntry } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import { agentLabel, isConversationAgent, isSpeculativeAgentId, nodeHasCapability, nodeSupportsConversation, type AgentThreadState, type NodeView } from "../client";
import {
	DEFAULT_CONVERSATION_TOOLS, type AgentCommand, type AgentInfo, type AgentSignal, type AgentSlashCommand,
	type AgentThinkingLevel, type AgentUIResponse, type ClientRole, type ConversationTools, type ServiceTier,
} from "../contract";
import { actionShortcut, type PageCommands } from "../keys";
import { EMPTY_AGENT_MUTATION_META, type AgentMutationMeta } from "../optimistic-ledger";
import { resolveSlashCommands } from "../slash-commands";
import { useAgentStreamSource, type AgentStreamSource } from "./AgentStreamContext";
import { AgentLiveStreamRegion, JumpToBottomChip, UserPromptBubble } from "./AgentThreadView";
import { ComposerAlertBanner, detectAutocompleteTrigger, filterSlashCommands } from "./ComposerDock";
import { ContextTelemetryTrigger, type HudStripPopover } from "./hud/HudBezel";
import { matchCatalogEntry, useModelCatalog } from "./hud/modelCatalogClient";
import { thinkingToChartEffort, type AgentTelemetrySnapshot } from "./hud/types";
import { shortAgo } from "./inbox";
import { findModelMetadata, isThinkingLevel, loadModelPreferences, saveLastSelection, type HarnessModelProvider, type ModelPreferences } from "./modelPreferences";
import { ModelPickerPopover } from "./ModelPickerPopover";
import { SidebarSearch } from "./SidebarSearch";
import { HOVER_ACTIONS_CLASS, SidebarHeader, useDebouncedAgentPrefetch, useSidebarSearch } from "./sidebarShared";
import { agentMark, StatusGlyph, WorkingRing } from "./status";
import { ThinkingEffortPicker } from "./ThinkingEffortPicker";
import {
	applyAutocompleteInsertion, applyModelSelectionCommand, errorMessage, handleAutocompleteMenuKeyDown, isAgentRunningState,
	LoadEarlierEntriesButton, SlashAutocompleteOptions, useAttachLifecycle, usePrewarmOnDraft,
	useReconciledOptimisticPrompts, useTranscriptEntryLoaders, useTranscriptScrollSync,
} from "./threadCanvasHooks";
import { useDelayedPending } from "./useDelayedPending";
import { groupTranscriptEntries, hasVisibleTranscriptItems } from "./WorklogGroup";

export interface ConversationEntry { key: string; node: NodeView; agent: AgentInfo }

export function conversationKey(nodeId: string, agentId: string): string {
	return `${nodeId}\n${agentId}`;
}

export function listConversations(nodes: readonly NodeView[]): ConversationEntry[] {
	const items: ConversationEntry[] = [];
	for (const node of nodes) {
		for (const agent of node.agents ?? []) {
			if (!agent.archived && isConversationAgent(agent)) items.push({ key: conversationKey(node.info.id, agent.agentId), node, agent });
		}
	}
	return items.sort((a, b) => {
		if (a.agent.pinned !== b.agent.pinned) return a.agent.pinned ? -1 : 1;
		return (b.agent.updatedAt ?? b.agent.createdAt ?? 0) - (a.agent.updatedAt ?? a.agent.createdAt ?? 0) || a.agent.agentId.localeCompare(b.agent.agentId);
	});
}

function partitionConversationNodes(nodes: readonly NodeView[]) {
	const connectedNodes = nodes.filter((n) => n.link.kind === "ready");
	const capableNodes = connectedNodes.filter(nodeSupportsConversation);
	return { connectedNodes, capableNodes, legacyOnly: connectedNodes.length > 0 && capableNodes.length === 0 };
}

const NODE_BADGE_CLASS = "shrink-0 rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 text-[11px] text-subtle";
const ROUND_SUBMIT_BTN = "ml-1 inline-flex size-[28px] items-center justify-center rounded-full bg-ink text-page transition-opacity hover:opacity-85";

const CONVERSATION_TOOL_ITEMS: readonly { key: keyof ConversationTools; label: string; description: string; Icon: typeof Bookmark }[] = [
	{ key: "memory", label: "Memory", description: "Remember facts and recall across conversations", Icon: Bookmark },
	{ key: "web", label: "Web", description: "Search and fetch web pages", Icon: Globe },
	{ key: "browser", label: "Browser", description: "Interact with live web pages in a browser", Icon: AppWindow },
	{ key: "mcp", label: "MCP", description: "Enable configured MCP server tools", Icon: Plug },
];

function ConversationToolPill({
	toolKey, label, description, Icon, enabled, syncing, disabled, onClick,
}: {
	toolKey: keyof ConversationTools; label: string; description: string; Icon: typeof Bookmark;
	enabled: boolean; syncing: boolean; disabled: boolean; onClick: () => void;
}) {
	const showHairline = useDelayedPending(syncing, { showDelayMs: 350, minHoldMs: 300 });
	return (
		<button
			type="button"
			aria-pressed={enabled}
			data-conversation-tool={toolKey}
			data-active={enabled ? "true" : undefined}
			disabled={disabled}
			onClick={onClick}
			{...tip(description)}
			className={cx(
				"relative inline-flex h-[26px] items-center gap-1.5 overflow-hidden rounded-[6px] px-2 text-[12px] transition-[background-color,color,scale] duration-(--dur-micro) ease-(--ease-standard) outline-none focus-visible:outline-2 focus-visible:outline-accent active:scale-[var(--scale-press)] disabled:opacity-45 motion-reduce:transition-none",
				enabled
					? "bg-[var(--ws-active,var(--color-soft))] font-medium text-ink ring-1 ring-inset ring-[var(--ws-line,var(--color-line-strong))]"
					: "text-subtle hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink",
			)}
		>
			{showHairline && <span aria-hidden="true" data-conversation-tool-syncing={toolKey} className="pika-hairline-sweep pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px]" />}
			<Icon size={13} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
			<span>{label}</span>
		</button>
	);
}

function ConversationActionsMenu({
	nodeId, agent, ariaLabel, triggerClassName, triggerAttrs, menuWidthClass, connected = true, running = false, compacting = false,
	onTogglePin, onCompact, onArchive, onStop, onDelete,
}: {
	nodeId: string; agent: AgentInfo; ariaLabel: string; triggerClassName: string; triggerAttrs: Record<string, string>; menuWidthClass: string;
	connected?: boolean; running?: boolean; compacting?: boolean;
	onTogglePin?: (nodeId: string, agent: AgentInfo) => void; onCompact?: () => void;
	onArchive?: (nodeId: string, agent: AgentInfo) => void; onStop?: () => void; onDelete?: (nodeId: string, agent: AgentInfo) => void;
}) {
	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger type="button" aria-label={ariaLabel} {...triggerAttrs} className={triggerClassName}>
				<Ellipsis size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
			</DropdownMenuTrigger>
			<DropdownMenuContent side="bottom" align="end" sideOffset={4} className={menuWidthClass}>
				{onTogglePin && <DropdownMenuItem onClick={() => onTogglePin(nodeId, agent)}>{agent.pinned ? "Unpin" : "Pin"}</DropdownMenuItem>}
				{onCompact && <DropdownMenuItem disabled={!connected || compacting} onClick={onCompact}>{compacting ? "Compacting…" : "Compact"}</DropdownMenuItem>}
				{onArchive && <DropdownMenuItem onClick={() => onArchive(nodeId, agent)}>Archive</DropdownMenuItem>}
				{((running && onStop) || onDelete) && <DropdownMenuSeparator />}
				{running && onStop && <DropdownMenuItem variant="destructive" disabled={!connected} onClick={onStop}>Stop process</DropdownMenuItem>}
				{onDelete && <DropdownMenuItem variant="destructive" onClick={() => onDelete(nodeId, agent)}>Delete</DropdownMenuItem>}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export interface ConversationsSidebarProps {
	nodes: readonly NodeView[];
	selectedKey?: string;
	isDraft?: boolean;
	darwinDesktop?: boolean;
	onSelect: (key: string) => void;
	onNewConversation: () => void;
	onPrefetchAgent?: (nodeId: string, agentId: string) => void;
	onTogglePin?: (nodeId: string, agent: AgentInfo) => void;
	onArchive?: (nodeId: string, agent: AgentInfo) => void;
	onDelete?: (nodeId: string, agent: AgentInfo) => void;
	onCollapse?: () => void;
	commands?: MutableRefObject<PageCommands>;
}

export function ConversationsSidebar({
	nodes, selectedKey, isDraft = false, darwinDesktop = false, onSelect, onNewConversation,
	onPrefetchAgent, onTogglePin, onArchive, onDelete, onCollapse, commands,
}: ConversationsSidebarProps) {
	const { query, setQuery, open: searchOpen, setOpen: setSearchOpen, inputRef: searchField } = useSidebarSearch(commands);
	const listRef = useRef<HTMLDivElement>(null);
	const rowMenu = useMenu();
	const { schedule: schedulePrefetch, cancel: cancelPrefetch } = useDebouncedAgentPrefetch(onPrefetchAgent);
	const now = Date.now();
	const conversations = useMemo(() => listConversations(nodes), [nodes]);
	const { connectedNodes, capableNodes, legacyOnly } = useMemo(() => partitionConversationNodes(nodes), [nodes]);
	const canSpawn = capableNodes.length > 0;
	const multiNode = nodes.length > 1;

	const needle = query.trim().toLowerCase();
	const filtered = useMemo(
		() => (needle ? conversations.filter((item) => agentLabel(item.agent).toLowerCase().includes(needle) || item.node.info.name.toLowerCase().includes(needle)) : conversations),
		[conversations, needle],
	);
	const pinned = useMemo(() => filtered.filter((item) => item.agent.pinned), [filtered]);
	const recents = useMemo(() => filtered.filter((item) => !item.agent.pinned), [filtered]);

	const openConversationMenu = (item: ConversationEntry, anchor: MenuAnchor) => {
		const items: MenuEntry[] = [
			{ id: "open", label: "Open", icon: "sparkle", run: () => onSelect(item.key) },
			...(onTogglePin ? [{ id: "pin", label: item.agent.pinned ? "Unpin" : "Pin", icon: "pin" as const, run: () => onTogglePin(item.node.info.id, item.agent) }] : []),
			"separator",
			{ id: "copy-session", label: "Copy Session ID", icon: "copy", run: () => void copyText(item.agent.sessionId) },
			...(onArchive || onDelete ? ["separator" as const] : []),
			...(onArchive ? [{ id: "archive", label: "Archive", icon: "fold" as const, run: () => onArchive(item.node.info.id, item.agent) }] : []),
			...(onDelete ? [{ id: "delete", label: "Delete…", icon: "trash" as const, danger: true, run: () => onDelete(item.node.info.id, item.agent) }] : []),
		];
		rowMenu.open({ anchor, items, label: agentLabel(item.agent), attrs: { "data-conversation-context-menu": item.agent.agentId } });
	};

	const renderRow = (item: ConversationEntry) => {
		const active = !isDraft && item.key === selectedKey;
		const isSpeculative = isSpeculativeAgentId(item.agent.agentId);
		const title = agentLabel(item.agent);
		const ts = item.agent.updatedAt ?? item.agent.createdAt;
		const prefetch = () => schedulePrefetch(item.node.info.id, item.agent.agentId, item.node.link.kind === "ready");
		return (
			<li
				key={item.key}
				className="group relative"
				data-conversation-item={item.agent.agentId}
				onContextMenu={(event) => {
					if (isSpeculative) return;
					event.preventDefault();
					event.stopPropagation();
					openConversationMenu(item, menuAtPointer(event).anchor);
				}}
			>
				<button
					type="button"
					aria-current={active ? "true" : undefined}
					data-active={active ? "true" : undefined}
					data-conversation-row={item.agent.agentId}
					onClick={() => onSelect(item.key)}
					onMouseEnter={prefetch}
					onMouseLeave={cancelPrefetch}
					onFocus={prefetch}
					onBlur={cancelPrefetch}
					onKeyDown={(event) => {
						if (isSpeculative || !isMenuKey(event)) return;
						event.preventDefault();
						event.stopPropagation();
						openConversationMenu(item, menuBelow(event.currentTarget).anchor);
					}}
					className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 pr-8 text-left ws-nav-row"
				>
					<StatusGlyph mark={agentMark(item.agent)} size={11} />
					<span className={cx("min-w-0 flex-1 truncate text-[13px]", active ? "font-medium text-ink" : "text-muted group-hover:text-ink")}>{title}</span>
					{multiNode && <span className={cx(NODE_BADGE_CLASS, "group-focus-within:hidden group-hover:hidden")}>{item.node.info.name}</span>}
					{ts !== undefined && <span className="shrink-0 text-[11px] text-subtle tnum group-focus-within:hidden group-hover:hidden">{shortAgo(ts, now)}</span>}
				</button>
				{!isSpeculative && (onTogglePin || onArchive || onDelete) && (
					<div className={cx("absolute inset-y-0 right-1.5", HOVER_ACTIONS_CLASS)}>
						<ConversationActionsMenu
							nodeId={item.node.info.id}
							agent={item.agent}
							ariaLabel={`Actions for ${title}`}
							triggerClassName="flex size-[22px] items-center justify-center rounded-[4px] ws-ghost"
							triggerAttrs={{ "data-conversation-row-menu": item.agent.agentId }}
							menuWidthClass="min-w-[152px]"
							onTogglePin={onTogglePin}
							onArchive={onArchive}
							onDelete={onDelete}
						/>
					</div>
				)}
			</li>
		);
	};

	const sections = [
		{ id: "pinned", label: "Pinned", ariaLabel: "Pinned conversations", items: pinned, icon: <Pin size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth fill="currentColor" aria-hidden="true" /> },
		{ id: "recents", label: "Recents", ariaLabel: "Recent conversations", items: recents, icon: null },
	] as const;

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-conversations-sidebar="">
			<SidebarHeader
				darwinDesktop={darwinDesktop}
				headerAttr="data-conversations-header"
				left={<h2 className="truncate text-[14px] font-semibold tracking-[-0.015em] text-ink">Conversations</h2>}
				onCollapse={onCollapse}
			/>

			<SidebarSearch
				inputRef={searchField}
				open={searchOpen}
				value={query}
				onChange={setQuery}
				onClose={() => setSearchOpen(false)}
				onArrowDown={() => listRef.current?.querySelector<HTMLElement>("[data-conversation-row]")?.focus()}
				placeholder="Filter conversations…"
				ariaLabel="Search conversations"
				inputAttrs={{ "data-conversations-search": "", "data-rail-filter": "" }}
			/>

			<div className="shrink-0 space-y-1.5 px-2 pb-2">
				<button
					type="button"
					disabled={!canSpawn}
					onClick={onNewConversation}
					data-new-conversation=""
					className="group flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[13px] font-medium text-ink transition-colors duration-[120ms] ws-nav-row disabled:cursor-not-allowed disabled:opacity-45"
				>
					<SquarePen size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" aria-hidden="true" />
					<span className="min-w-0 flex-1 truncate">New Conversation</span>
				</button>

				{legacyOnly && (
					<p role="status" data-conversation-capability-notice="" className="rounded-[4px] border border-[var(--ws-line,var(--color-line))] p-2.5 text-[11px] leading-[1.45] text-muted">
						Update <code className="font-mono text-[11px] text-ink">pika-node</code> on {connectedNodes.map((n) => n.info.name).join(", ")} to start repo-less Conversations.
					</p>
				)}

				{connectedNodes.length === 0 && (
					<p role="status" data-conversation-no-nodes="" className="px-1.5 py-1 text-[12px] text-subtle">
						Connect a node to start a conversation.
					</p>
				)}
			</div>

			<div
				ref={listRef}
				className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-3"
				data-conversations-list=""
				onContextMenu={(event) => {
					if (!canSpawn) return;
					event.preventDefault();
					rowMenu.open({
						...menuAtPointer(event),
						items: [{ id: "new-conversation", label: "New Conversation", icon: "sparkle", run: onNewConversation }],
						label: "Conversations",
						attrs: { "data-conversations-bg-menu": "" },
					});
				}}
			>
				{filtered.length === 0 && (
					<p className="px-2 py-2 text-[12px] text-subtle" data-conversations-empty="">
						{needle ? `No conversations match “${query.trim()}”` : "No conversations yet"}
					</p>
				)}

				{sections.map(
					(sec) =>
						sec.items.length > 0 && (
							<section key={sec.id} aria-label={sec.ariaLabel} data-conversations-section={sec.id} className="overflow-hidden ws-card">
								<div className="flex h-7 items-center gap-1.5 px-2 text-[11px] font-medium text-subtle">
									{sec.icon}
									<span className="flex-1">{sec.label}</span>
									<span className="tnum">{sec.items.length}</span>
								</div>
								<ul className="space-y-0.5 p-1">{sec.items.map(renderRow)}</ul>
							</section>
						),
				)}
			</div>
			{rowMenu.menu}
		</div>
	);
}

export interface ConversationCanvasProps {
	nodes: readonly NodeView[];
	active?: ConversationEntry;
	thread?: AgentThreadState;
	providers?: readonly HarnessModelProvider[];
	providersByNode?: ReadonlyMap<string, readonly HarnessModelProvider[]>;
	clientRole?: ClientRole;
	clientRoleOf?: (nodeId: string) => ClientRole | undefined;
	onConnectProvider?: (providerId?: string, nodeId?: string) => void;
	onSpawnConversation: (
		nodeId: string,
		input: { message: string; provider?: string; model?: string; thinking?: AgentThinkingLevel; serviceTier?: ServiceTier; conversationTools: ConversationTools },
	) => Promise<void>;
	onChangeServiceTier?: (nodeId: string, agentId: string, tier: ServiceTier) => void | Promise<void>;
	onToggleTool?: (nodeId: string, agentId: string, tool: keyof ConversationTools) => Promise<void>;
	onUpdateTools: (nodeId: string, agentId: string, tools: ConversationTools) => Promise<void>;
	availableCommands?: readonly AgentSlashCommand[];
	resolveCommands?: (nodeId: string, agentId: string | undefined) => readonly AgentSlashCommand[];
	mutationMeta?: AgentMutationMeta;
	onAttach: (nodeId: string, agentId: string) => void;
	onDetach: (nodeId: string, agentId: string) => void;
	onLoadMore?: (nodeId: string, agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (nodeId: string, agentId: string, entryId: string) => Promise<string>;
	onCommand: (nodeId: string, agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarm?: (nodeId: string, agentId: string) => void;
	supportsAtomicConfig?: boolean;
	onRespond: (nodeId: string, agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop: (nodeId: string, agentId: string, signal?: AgentSignal) => Promise<void>;
	onTogglePin?: (nodeId: string, agent: AgentInfo) => void;
	onArchive?: (nodeId: string, agent: AgentInfo) => void;
	onDelete?: (nodeId: string, agent: AgentInfo) => void;
	onQuickOpen?: () => void;
	streamSource?: AgentStreamSource | null;
	storeOwnedOptimistic?: boolean;
}

interface DraftModelConfig {
	provider?: string;
	modelId?: string;
	thinking?: AgentThinkingLevel;
	serviceTier?: ServiceTier;
}

export function ConversationCanvas({
	nodes, active, thread, providers = [], providersByNode, clientRole, clientRoleOf, onConnectProvider, onSpawnConversation,
	onChangeServiceTier, onToggleTool, onUpdateTools, availableCommands, resolveCommands, mutationMeta, onAttach, onDetach,
	onLoadMore, onReadEntry, onCommand, onPrewarm, supportsAtomicConfig, onRespond, onStop, onTogglePin, onArchive, onDelete,
	onQuickOpen, streamSource, storeOwnedOptimistic = false,
}: ConversationCanvasProps) {
	const resolvedStreamSource = useAgentStreamSource(streamSource);
	const { connectedNodes, capableNodes, legacyOnly } = useMemo(() => partitionConversationNodes(nodes), [nodes]);

	const [draftNodeId, setDraftNodeId] = useState<string>(() => capableNodes[0]?.info.id ?? "");
	const [draftTools, setDraftTools] = useState<ConversationTools>(() => ({ ...DEFAULT_CONVERSATION_TOOLS }));
	const [modelPrefs, setModelPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [draftModel, setDraftModel] = useState<DraftModelConfig>(() => ({
		provider: modelPrefs.lastModel?.provider,
		modelId: modelPrefs.lastModel?.modelId,
		thinking: isThinkingLevel(modelPrefs.lastThinking) ? modelPrefs.lastThinking : "medium",
		serviceTier: modelPrefs.lastServiceTier,
	}));
	const [message, setMessage] = useState("");
	const [caret, setCaret] = useState(0);
	const [autocompleteIndex, setAutocompleteIndex] = useState(0);
	const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
	const [hudPopover, setHudPopover] = useState<HudStripPopover>(null);
	const [modelPickerOpen, setModelPickerOpen] = useState(false);
	const [draftPending, setDraftPending] = useState<{ id: string; text: string } | null>(null);
	const [error, setError] = useState<string>();

	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const composerBoxRef = useRef<HTMLDivElement>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const composingRef = useRef(false);
	const configSeqRef = useRef(0);
	const prevActiveIdRef = useRef<string | undefined>(active?.agent.agentId);
	const draftPendingRef = useRef<{ id: string; text: string } | null>(null);
	const draftSpawnSeqRef = useRef(0);
	const activePendingForSeqRef = useRef<{ seq: number; pendingId: string } | null>(null);
	const slashListId = useId();

	useEffect(() => {
		if (capableNodes.length === 0) setDraftNodeId("");
		else if (!capableNodes.some((n) => n.info.id === draftNodeId)) setDraftNodeId(capableNodes[0]!.info.id);
	}, [capableNodes, draftNodeId]);

	const activeNodeId = active?.node.info.id;
	const activeAgentId = active?.agent.agentId;
	const isSpeculativeActive = Boolean(activeAgentId && isSpeculativeAgentId(activeAgentId));
	const activeConnected = active ? active.node.link.kind === "ready" : capableNodes.length > 0;
	const entries = thread?.entries ?? [];
	const { usesStoreOptimistic, visibleOptimisticPrompts, setLocalOptimisticPrompts } = useReconciledOptimisticPrompts({
		agentId: activeAgentId, entries, storePrompts: thread?.optimisticPrompts, storeOwnedOptimistic,
	});
	const effectiveNodeId = active
		? active.node.info.id
		: capableNodes.some((n) => n.info.id === draftNodeId)
			? draftNodeId
			: (capableNodes[0]?.info.id ?? "");
	const resolvedProviders = useMemo(
		() => (effectiveNodeId && providersByNode ? (providersByNode.get(effectiveNodeId) ?? []) : providers),
		[effectiveNodeId, providersByNode, providers],
	);
	const resolvedClientRole = effectiveNodeId && clientRoleOf ? clientRoleOf(effectiveNodeId) : clientRole;
	const handleConnectProvider = useMemo(
		() => (onConnectProvider ? (providerId?: string) => onConnectProvider(providerId, effectiveNodeId || undefined) : undefined),
		[onConnectProvider, effectiveNodeId],
	);

	useAttachLifecycle({ nodeId: activeNodeId, agentId: activeAgentId, connected: activeConnected, onAttach, onDetach });

	useEffect(() => {
		const prevId = prevActiveIdRef.current;
		prevActiveIdRef.current = activeAgentId;
		const prevWasSpec = isSpeculativeAgentId(prevId);
		if (!prevWasSpec) setError(undefined);
		setHudPopover(null);
		if (activeAgentId) {
			if (prevId === undefined && isSpeculativeAgentId(activeAgentId)) {
				activePendingForSeqRef.current = { seq: draftSpawnSeqRef.current, pendingId: activeAgentId };
			} else if (activePendingForSeqRef.current?.pendingId !== activeAgentId) {
				activePendingForSeqRef.current = null;
			}
			const pending = draftPendingRef.current;
			if (pending) {
				draftPendingRef.current = null;
				setDraftPending(null);
				if (!usesStoreOptimistic) {
					setLocalOptimisticPrompts((prev) =>
						prev.some((item) => item.id === pending.id)
							? prev
							: [...prev, { id: pending.id, agentId: activeAgentId, text: pending.text, imageCount: 0, baselineLastEntryId: null, waking: true, settled: true }],
					);
				}
			}
			if (!prevWasSpec && prevId !== undefined) setLocalOptimisticPrompts([]);
		} else {
			if (!prevWasSpec) activePendingForSeqRef.current = null;
			setLocalOptimisticPrompts([]);
		}
	}, [activeNodeId, activeAgentId, setLocalOptimisticPrompts, usesStoreOptimistic]);

	const fallbackStreamingMessages = thread?.streamingMessages ?? [];
	const fallbackBashExecutions = thread?.bashExecutions ?? [];
	const notices = thread?.notices ?? [];
	const pendingRequests = useMemo(() => active?.agent.pendingRequests ?? [], [active?.agent.pendingRequests]);
	const resolvedApprovals = useMemo(() => thread?.resolvedApprovals ?? [], [thread?.resolvedApprovals]);
	const grouped = useMemo(() => groupTranscriptEntries(entries), [entries]);
	const hasVisibleEntries = useMemo(() => hasVisibleTranscriptItems(grouped), [grouped]);

	const effectiveNode = useMemo(() => (effectiveNodeId ? nodes.find((n) => n.info.id === effectiveNodeId) : undefined), [effectiveNodeId, nodes]);
	const effectiveMutationMeta = mutationMeta ?? (activeAgentId ? active?.node.agentMutationMeta?.get(activeAgentId) : undefined) ?? EMPTY_AGENT_MUTATION_META;
	const resolvedSlashCommands = useMemo(() => {
		if (availableCommands && availableCommands.length > 0) return availableCommands;
		if (resolveCommands && effectiveNodeId) return resolveCommands(effectiveNodeId, activeAgentId);
		return resolveSlashCommands("conversation", thread?.availableCommands ?? thread?.lastKnownCommands, effectiveNode?.learnedCommands?.conversation);
	}, [activeAgentId, availableCommands, effectiveNode?.learnedCommands?.conversation, effectiveNodeId, resolveCommands, thread?.availableCommands, thread?.lastKnownCommands]);

	const slashTrigger = useMemo(() => {
		const detected = detectAutocompleteTrigger(message, Math.min(caret, message.length));
		return detected?.kind === "slash" ? detected : null;
	}, [caret, message]);
	const slashTriggerKey = slashTrigger ? `slash:${slashTrigger.start}:${slashTrigger.query}` : null;
	const slashSuggestions = useMemo(
		() => (slashTrigger && resolvedSlashCommands.length > 0 ? filterSlashCommands(slashTrigger.query, resolvedSlashCommands) : []),
		[resolvedSlashCommands, slashTrigger],
	);
	const composerDisabled = !active && capableNodes.length === 0;
	const slashOpen = Boolean(slashTrigger && slashSuggestions.length > 0 && slashTriggerKey !== dismissedTriggerKey && !composerDisabled);
	const activeSlashIndex = slashSuggestions.length > 0 ? Math.min(autocompleteIndex, slashSuggestions.length - 1) : 0;

	const applySlashAutocomplete = (index: number) => {
		const picked = slashTrigger ? slashSuggestions[index] : undefined;
		if (!slashTrigger || !picked) return;
		applyAutocompleteInsertion({
			text: message, start: slashTrigger.start, end: slashTrigger.end, insertion: `/${picked.name.replace(/^\/+/, "")} `,
			textareaRef, setText: setMessage, setCaret, setIndex: setAutocompleteIndex, setDismissed: setDismissedTriggerKey,
		});
	};

	const showDraftPendingStatus = useDelayedPending(Boolean(!active && draftPending), { showDelayMs: 200, minHoldMs: 300 });
	const stableConversationKey =
		activeNodeId && activeAgentId
			? thread?.speculativeNonce ? `${activeNodeId}:spec:${thread.speculativeNonce}` : `${activeNodeId}:${activeAgentId}`
			: null;
	const anchorThreadKey = stableConversationKey
		? thread?.speculativeNonce ? stableConversationKey : `${stableConversationKey}:${thread?.sessionId ?? active?.agent.sessionId ?? ""}`
		: null;
	const { isDetached, hasUnread, scrollToBottom, onContentMutate, handleStreamMutate } = useTranscriptScrollSync({
		scrollRef, contentRef, threadKey: stableConversationKey, anchorThreadKey,
		firstEntryId: entries[0]?.id ?? null, entryCount: entries.length,
		itemCount: grouped.length + visibleOptimisticPrompts.length + pendingRequests.length + resolvedApprovals.length,
		enabled: Boolean(stableConversationKey),
	});

	const runState = thread?.runState ?? active?.agent.runState ?? "idle";
	const running = active !== undefined && isAgentRunningState(runState);
	const interrupted = active !== undefined && (runState === "interrupted" || Boolean(thread?.hostExit));
	const atomicConfigSupported = supportsAtomicConfig ?? nodeHasCapability(active?.node, "agent.atomic_config");
	const cancelPrewarmTimer = usePrewarmOnDraft({
		canPrewarm: Boolean(active && activeConnected && !isSpeculativeActive && !active.agent.archived && runState === "hibernated" && onPrewarm),
		disabled: composerDisabled,
		hasDraft: message.trim().length > 0,
		scopeKey: activeNodeId && activeAgentId ? `${activeNodeId}:${activeAgentId}` : undefined,
		onPrewarm: onPrewarm && activeNodeId && activeAgentId ? () => onPrewarm(activeNodeId, activeAgentId) : undefined,
	});
	const attaching = Boolean(
		active && activeConnected && !isSpeculativeActive && thread?.speculativePhase === undefined && runState !== "hibernated" &&
		(thread === undefined || thread.hydrationState === "loading"),
	);
	const compacting = Boolean(thread?.compacting || effectiveMutationMeta.compactingSince);
	const aborting = Boolean(effectiveMutationMeta.abortingSince);

	const currentProvider = active ? active.agent.provider : draftModel.provider;
	const currentModelId = active ? active.agent.model : draftModel.modelId;
	const currentThinking: AgentThinkingLevel | undefined = active
		? isThinkingLevel(active.agent.thinking) ? active.agent.thinking : undefined
		: draftModel.thinking;
	const currentServiceTier: ServiceTier | undefined = active ? active.agent.serviceTier : draftModel.serviceTier;
	const currentModelMeta = useMemo(
		() => (currentProvider && currentModelId ? findModelMetadata(resolvedProviders, currentProvider, currentModelId) : undefined),
		[resolvedProviders, currentProvider, currentModelId],
	);
	const fallbackTelemetry = (thread as (AgentThreadState & { telemetry?: AgentTelemetrySnapshot }) | undefined)?.telemetry ?? active?.agent.telemetry;
	const catalog = useModelCatalog(Boolean(modelPickerOpen || hudPopover !== null || fallbackTelemetry?.usage));
	const activeCatalogModel = useMemo(
		() => matchCatalogEntry(catalog.models, currentProvider, currentModelId),
		[catalog.models, currentModelId, currentProvider],
	);
	const effectiveServiceTier: ServiceTier = useMemo(() => {
		const candidate = currentServiceTier ?? "standard";
		return !activeCatalogModel || activeCatalogModel.tiers.includes(candidate) ? candidate : "standard";
	}, [activeCatalogModel, currentServiceTier]);
	const hudStreamTarget = useMemo(
		() => (active && resolvedStreamSource ? { source: resolvedStreamSource, node: active.node.info.id, agentId: active.agent.agentId } : null),
		[active, resolvedStreamSource],
	);
	const currentTools: ConversationTools = active ? (active.agent.conversationTools ?? DEFAULT_CONVERSATION_TOOLS) : draftTools;

	const runActiveCmd = useCallback(
		async (command: AgentCommand) => {
			if (!activeNodeId || !activeAgentId) return;
			setError(undefined);
			try { await onCommand(activeNodeId, activeAgentId, command); } catch (failure) { setError(errorMessage(failure)); }
		},
		[activeAgentId, activeNodeId, onCommand],
	);
	const handleForkEntry = useCallback((entryId: string) => void runActiveCmd({ type: "fork", entryId }), [runActiveCmd]);
	const handleNavigateTreeEntry = useCallback((targetId: string) => void runActiveCmd({ type: "navigate_tree", targetId }), [runActiveCmd]);
	const handleRespondApproval = useCallback(
		(requestId: string, response: AgentUIResponse) =>
			activeNodeId && activeAgentId ? onRespond(activeNodeId, activeAgentId, requestId, response) : Promise.resolve(),
		[activeAgentId, activeNodeId, onRespond],
	);

	const runAsync = (promise: Promise<unknown>) => {
		setError(undefined);
		void promise.catch((failure) => setError(errorMessage(failure)));
	};

	const handleSelectModel = (nextProvider: string, nextModelId: string, nextServiceTier?: ServiceTier, nextThinking?: AgentThinkingLevel) => {
		if (active) {
			applyModelSelectionCommand({
				nextProvider, nextModelId, currentServiceTier, nextServiceTier, nextThinking,
				supportsAtomicConfig: atomicConfigSupported, setModelPrefs, runCmd: runActiveCmd,
			});
			return;
		}
		const includeTier = nextServiceTier !== undefined && nextServiceTier !== (currentServiceTier ?? "standard");
		setModelPrefs((current) =>
			saveLastSelection({
				provider: nextProvider, modelId: nextModelId,
				...(includeTier ? { serviceTier: nextServiceTier } : {}),
				...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
			}, current),
		);
		setDraftModel((prev) => ({
			...prev, provider: nextProvider, modelId: nextModelId,
			...(nextServiceTier ? { serviceTier: nextServiceTier } : {}),
			...(nextThinking ? { thinking: nextThinking } : {}),
		}));
	};

	const handleSelectThinking = (level: AgentThinkingLevel) => {
		setModelPrefs((current) => saveLastSelection({ thinking: level }, current));
		if (active) void runActiveCmd({ type: "set_thinking_level", level });
		else setDraftModel((prev) => ({ ...prev, thinking: level }));
	};

	const handleSelectServiceTier = (tier: ServiceTier) => {
		setModelPrefs((current) => saveLastSelection({ serviceTier: tier }, current));
		if (active) {
			if (onChangeServiceTier) runAsync(Promise.resolve(onChangeServiceTier(active.node.info.id, active.agent.agentId, tier)));
		} else {
			setDraftModel((prev) => ({ ...prev, serviceTier: tier }));
		}
	};

	const handleToggleTool = (key: keyof ConversationTools) => {
		setError(undefined);
		if (!active) { setDraftTools((prev) => ({ ...prev, [key]: !prev[key] })); return; }
		if (!activeConnected) return;
		runAsync(
			onToggleTool
				? onToggleTool(active.node.info.id, active.agent.agentId, key)
				: onUpdateTools(active.node.info.id, active.agent.agentId, { ...currentTools, [key]: !currentTools[key] }),
		);
	};

	const resetComposer = () => { setMessage(""); setCaret(0); setDismissedTriggerKey(null); };

	const handleSubmit = async () => {
		const trimmed = message.trim();
		if (!trimmed) return;
		cancelPrewarmTimer();
		setError(undefined);
		if (!active) {
			if (draftPending || !effectiveNodeId) return;
			const draftOptId = `cdraft-${Date.now()}-${++configSeqRef.current}`;
			const spawnSeq = ++draftSpawnSeqRef.current;
			activePendingForSeqRef.current = null;
			resetComposer();
			const nextPending = { id: draftOptId, text: trimmed };
			draftPendingRef.current = nextPending;
			setDraftPending(nextPending);
			try {
				await onSpawnConversation(effectiveNodeId, {
					message: trimmed,
					...(draftModel.provider ? { provider: draftModel.provider } : {}),
					...(draftModel.modelId ? { model: draftModel.modelId } : {}),
					...(draftModel.thinking ? { thinking: draftModel.thinking } : {}),
					...(draftModel.serviceTier ? { serviceTier: draftModel.serviceTier } : {}),
					conversationTools: draftTools,
				});
			} catch (failure) {
				if (draftPendingRef.current?.id === draftOptId) { draftPendingRef.current = null; setDraftPending(null); }
				const currentActive = prevActiveIdRef.current;
				const bound = activePendingForSeqRef.current as { seq: number; pendingId: string } | null;
				const stillOwnsView =
					draftSpawnSeqRef.current === spawnSeq &&
					(currentActive === undefined || (bound !== null && bound.seq === spawnSeq && currentActive === bound.pendingId));
				if (stillOwnsView) {
					setMessage((cur) => (cur === "" ? trimmed : cur));
					setError(errorMessage(failure));
					queueMicrotask(() => textareaRef.current?.focus());
				}
			}
			return;
		}

		if (!activeConnected) return;
		const targetAgentId = active.agent.agentId;
		const isSlashCommand = trimmed.startsWith("/");
		const localOptId = !usesStoreOptimistic && !isSlashCommand ? `copt-${Date.now()}-${++configSeqRef.current}` : undefined;
		if (localOptId) {
			setLocalOptimisticPrompts((prev) => [
				...prev,
				{
					id: localOptId, agentId: targetAgentId, text: trimmed, imageCount: 0, baselineLastEntryId: entries.at(-1)?.id ?? null,
					waking: runState === "hibernated" || runState === "interrupted" || runState === "queued" || thread?.speculativePhase !== undefined,
					settled: false,
				},
			]);
		}
		if (!isSlashCommand) onContentMutate({ forcePin: true });
		resetComposer();
		try {
			await onCommand(active.node.info.id, targetAgentId, { type: running ? "steer" : "prompt", message: trimmed });
			if (localOptId) setLocalOptimisticPrompts((prev) => prev.map((item) => (item.id === localOptId ? { ...item, settled: true } : item)));
		} catch (failure) {
			if (localOptId) setLocalOptimisticPrompts((prev) => prev.filter((item) => item.id !== localOptId));
			if (prevActiveIdRef.current === targetAgentId) {
				setMessage((cur) => (cur === "" ? trimmed : cur));
				setError(errorMessage(failure));
			}
		}
	};

	const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (
			slashOpen &&
			handleAutocompleteMenuKeyDown({
				event, suggestionCount: slashSuggestions.length, activeIndex: activeSlashIndex, isSlash: true, currentText: message,
				pickedSlashName: slashSuggestions[activeSlashIndex]?.name, composing: composingRef.current,
				onIndexChange: setAutocompleteIndex, onDismiss: () => setDismissedTriggerKey(slashTriggerKey),
				onApply: applySlashAutocomplete, onSubmitExactSlash: () => void handleSubmit(),
			})
		) return;
		if (event.key === "Escape" && hudPopover !== null) {
			event.preventDefault();
			event.stopPropagation();
			setHudPopover(null);
			return;
		}
		if (event.key === "Enter" && !event.shiftKey && !composingRef.current && !event.nativeEvent.isComposing) {
			event.preventDefault();
			void handleSubmit();
		}
	};

	const loadMoreForActive = useCallback(
		(beforeId: string) => (active && onLoadMore ? onLoadMore(active.node.info.id, active.agent.agentId, beforeId) : Promise.resolve()),
		[active, onLoadMore],
	);
	const readEntryForActive = useMemo(
		() => (activeNodeId && activeAgentId && onReadEntry ? (entryId: string) => onReadEntry(activeNodeId, activeAgentId, entryId) : undefined),
		[activeAgentId, activeNodeId, onReadEntry],
	);
	const { loadingMore, showLoadingMore, loadingEntries, handleLoadMore, handleReadEntryAction } = useTranscriptEntryLoaders({
		firstEntryId: entries[0]?.id, onLoadMore: active && onLoadMore ? loadMoreForActive : undefined, onReadEntry: readEntryForActive, onError: setError,
	});

	const syncCaret = (el: HTMLTextAreaElement) => {
		const nextCaret = el.selectionStart ?? el.value.length;
		setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
	};

	const controlsDisabled = !activeConnected;
	const canSend = Boolean(message.trim()) && (active ? activeConnected : capableNodes.length > 0 && !draftPending);
	const title = active ? agentLabel(active.agent) : draftPending ? draftPending.text.slice(0, 72) : "New Conversation";

	return (
		<div
			className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--ws-inset,var(--color-page))] text-ink"
			data-conversation-canvas=""
			data-conversation-id={active?.agent.agentId ?? "draft"}
			{...(effectiveNodeId ? { "data-conversation-node-id": effectiveNodeId } : {})}
		>
			<header className="flex h-10 shrink-0 items-center justify-between gap-2 px-5">
				<div className="flex min-w-0 items-center gap-2">
					{active && <StatusGlyph mark={agentMark({ ...active.agent, runState })} size={11} />}
					<h1 className="truncate text-[14px] font-semibold text-ink" data-conversation-title="">{title}</h1>
					{active && nodes.length > 1 && <span className={NODE_BADGE_CLASS}>{active.node.info.name}</span>}
				</div>

				<div className="flex shrink-0 items-center gap-1.5">
					{!active && capableNodes.length > 1 && (
						<label className="inline-flex items-center gap-1.5 text-[12px] text-subtle">
							<span>Node</span>
							<select
								value={effectiveNodeId}
								onChange={(event) => setDraftNodeId(event.target.value)}
								aria-label="Conversation node"
								data-conversation-node-select=""
								className="h-6 rounded-[6px] border border-line bg-page px-2 text-[12px] text-ink outline-none focus-visible:border-accent"
							>
								{capableNodes.map((n) => <option key={n.info.id} value={n.info.id}>{n.info.name}</option>)}
							</select>
						</label>
					)}

					{onQuickOpen && (
						<button
							type="button"
							className={BAR_BUTTON}
							aria-label="Quick search"
							onClick={onQuickOpen}
							{...tip(
								actionShortcut("quickOpen")
									? `Search threads, conversations & files… (${actionShortcut("quickOpen")})`
									: "Search threads, conversations & files…",
							)}
							data-quick-open-bar=""
						>
							<Search size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="shrink-0" />
						</button>
					)}

					{active && !isSpeculativeActive && (
						<ConversationActionsMenu
							nodeId={active.node.info.id}
							agent={active.agent}
							ariaLabel="Conversation actions"
							triggerClassName="inline-flex size-7 items-center justify-center rounded-[6px] ws-ghost"
							triggerAttrs={{ "data-conversation-overflow": "" }}
							menuWidthClass="min-w-[168px]"
							connected={activeConnected}
							running={running}
							compacting={compacting}
							onTogglePin={onTogglePin}
							onCompact={() => void runActiveCmd({ type: "compact" })}
							onArchive={onArchive}
							onStop={() => void onStop(active.node.info.id, active.agent.agentId, "SIGTERM")}
							onDelete={onDelete}
						/>
					)}
				</div>
			</header>

			{interrupted && (
				<div className="shrink-0 px-5 pb-2" data-conversation-interrupted="">
					<div className="mx-auto w-full max-w-[760px]">
						<Callout tone="red" title="Conversation worker exited unexpectedly">
							<div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
								<span>Send a message or click Continue to resume.</span>
								<button type="button" disabled={!activeConnected} onClick={() => void runActiveCmd({ type: "prompt", message: "Continue" })} className={cx(BUTTON.primary, "h-7 px-3 text-[12px]")}>
									Continue
								</button>
							</div>
						</Callout>
					</div>
				</div>
			)}

			<div className="relative flex min-h-0 flex-1 flex-col">
				<div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4 select-text" data-conversation-stream="">
					<div ref={contentRef} className="mx-auto flex w-full max-w-[740px] flex-col gap-2.5">
						{!active ? (
							draftPending ? (
								<div className="flex flex-col gap-2.5" data-conversation-speculative-draft="">
									<UserPromptBubble key={draftPending.id} surfaceId={draftPending.id} text={draftPending.text} imageCount={0} optimistic surface="conversation" connected={activeConnected} />
									{showDraftPendingStatus && (
										<div className="flex items-center gap-2 text-[12px] text-subtle" data-conversation-pending-status="">
											<WorkingRing size={11} />
											<span>Starting conversation…</span>
										</div>
									)}
								</div>
							) : (
								<div className="flex flex-col items-center justify-center py-16 text-center" data-conversation-draft-empty="">
									<KubaiConversationHero size={48} className="mb-3" />
									<h2 className="text-[18px] font-semibold tracking-[-0.02em] text-ink">Start a conversation</h2>
									<p className="mt-1.5 max-w-[420px] text-[13px] leading-[1.55] text-muted">
										General chat without a repository, git tree, or coding sandbox. Toggle Memory, Web, Browser, or MCP tools below anytime.
									</p>
									{legacyOnly && (
										<div className="mt-5 w-full max-w-[460px] text-left" data-conversation-capability-callout="">
											<Callout title="Update pika-node to enable Conversations">
												<p className="text-[13px] leading-[1.5]">
													Connected node{connectedNodes.length === 1 ? "" : "s"} ({connectedNodes.map((n) => n.info.name).join(", ")}) do not advertise the{" "}
													<code className="font-mono text-[12px]">conversation</code> capability yet. Upgrade <code className="font-mono text-[12px]">pika-node</code> to create repo-less Conversations.
												</p>
											</Callout>
										</div>
									)}
								</div>
							)
						) : (
							<>
								{thread?.hasMoreBefore && entries.length > 0 && onLoadMore && (
									<LoadEarlierEntriesButton disabled={!activeConnected || loadingMore} showLoading={showLoadingMore} onClick={() => void handleLoadMore()} />
								)}

								<AgentLiveStreamRegion
									key={stableConversationKey ?? `${active.node.info.id}:${active.agent.agentId}`}
									streamSource={resolvedStreamSource}
									node={active.node.info.id}
									agentId={active.agent.agentId}
									surface="conversation"
									grouped={grouped}
									hasVisibleEntries={hasVisibleEntries}
									visibleOptimisticPrompts={visibleOptimisticPrompts}
									loadedEntries={thread?.loadedEntries}
									loadingEntries={loadingEntries}
									fallbackStreamingMessages={fallbackStreamingMessages}
									fallbackBashExecutions={fallbackBashExecutions}
									running={running}
									connected={activeConnected}
									attaching={attaching}
									speculativePhase={thread?.speculativePhase}
									emptyMessage={runState === "hibernated" ? "This conversation is hibernated. Send a message below to wake it." : "Send a message below to begin."}
									pendingWakingLabel="Waking conversation…"
									pendingThinkingLabel="Thinking…"
									{...(handleReadEntryAction ? { onReadEntry: handleReadEntryAction } : {})}
									onFork={handleForkEntry}
									onNavigateTree={handleNavigateTreeEntry}
									onStreamMutate={handleStreamMutate}
									pendingRequests={pendingRequests}
									resolvedApprovals={resolvedApprovals}
									lastRollback={effectiveMutationMeta.lastRollback}
									onRespond={handleRespondApproval}
								/>

								{notices.map((n) => <Callout key={n.id} tone={n.tone === "error" ? "red" : undefined} title={n.title}>{n.message}</Callout>)}
							</>
						)}
					</div>
				</div>
				{active && <JumpToBottomChip visible={isDetached} hasUnread={hasUnread} onClick={() => scrollToBottom()} />}
			</div>

			<div className="shrink-0 px-5 pt-2 pb-4">
				{error && (
					<div className="mx-auto mb-2 w-full max-w-[760px]">
						<ComposerAlertBanner
							message={error}
							onDismiss={() => setError(undefined)}
							dataAttr={{ "data-conversation-error": "" }}
						/>
					</div>
				)}
				<div
					ref={composerBoxRef}
					className="surface-composer mx-auto w-full max-w-[760px] rounded-[12px] border border-line-strong bg-raised shadow-[var(--shadow-composer,var(--shadow-hud))] transition-colors duration-[120ms] focus-within:border-ink/25"
					data-conversation-composer=""
				>
					<Popover open={slashOpen} modal={false}>
						<PopoverContent anchor={composerBoxRef} side="top" align="start" sideOffset={6} initialFocus={false} finalFocus={false} className="w-[min(460px,calc(100vw-24px))] p-1" data-conversation-autocomplete="slash">
							<div id={slashListId} role="listbox" aria-label="Slash commands" className="max-h-60 overflow-y-auto">
								<SlashAutocompleteOptions listId={slashListId} suggestions={slashSuggestions} activeIndex={activeSlashIndex} optionRadius="rounded-[4px]" onHover={setAutocompleteIndex} onPick={applySlashAutocomplete} />
							</div>
						</PopoverContent>
					</Popover>

					{active && (
						<ContextTelemetryTrigger
							streamTarget={hudStreamTarget}
							telemetry={fallbackTelemetry}
							contextUsage={active.agent.contextUsage}
							onCompact={!isSpeculativeActive ? () => void runActiveCmd({ type: "compact" }) : undefined}
							compacting={compacting}
							activeCatalogModel={activeCatalogModel}
							serviceTier={effectiveServiceTier}
							chartEffort={thinkingToChartEffort(currentThinking)}
							running={running}
							disabled={composerDisabled || !activeConnected}
							activePopover={hudPopover}
							onActivePopoverChange={(next) => { setHudPopover(next); if (next !== null) setModelPickerOpen(false); }}
							suppressHover={modelPickerOpen || slashOpen}
						/>
					)}

					<div className="px-3.5 pt-3 pb-2">
						<textarea
							ref={textareaRef}
							rows={2}
							value={message}
							disabled={composerDisabled}
							aria-autocomplete="list"
							aria-controls={slashOpen ? slashListId : undefined}
							aria-activedescendant={slashOpen ? `${slashListId}-${activeSlashIndex}` : undefined}
							onChange={(event) => {
								setMessage(event.target.value);
								syncCaret(event.target);
								setAutocompleteIndex((cur) => (cur === 0 ? cur : 0));
								setDismissedTriggerKey((cur) => (cur === null ? cur : null));
							}}
							onClick={(event) => syncCaret(event.currentTarget)}
							onKeyUp={(event) => { if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Escape") syncCaret(event.currentTarget); }}
							onSelect={(event) => syncCaret(event.currentTarget)}
							onCompositionStart={() => { composingRef.current = true; }}
							onCompositionEnd={() => { composingRef.current = false; }}
							onKeyDown={handleKeyDown}
							placeholder={!active && capableNodes.length === 0 ? "Connect an updated pika-node to start a conversation…" : running ? "Send a steering message…" : "Ask anything, or / for commands…"}
							aria-label="Conversation message"
							data-conversation-input=""
							className="max-h-48 min-h-[44px] w-full resize-none bg-transparent font-reading text-[15px] leading-[1.55] text-ink outline-none placeholder:text-subtle disabled:cursor-not-allowed disabled:opacity-50"
						/>

						<div className="mt-1.5 flex min-h-[34px] flex-wrap items-center justify-between gap-2 pt-1">
							<div className="flex flex-wrap items-center gap-1">
								<ModelPickerPopover
									providers={resolvedProviders}
									provider={currentProvider}
									modelId={currentModelId}
									disabled={controlsDisabled}
									open={modelPickerOpen}
									onOpenChange={(next) => { setModelPickerOpen(next); if (next) setHudPopover(null); }}
									onSelect={handleSelectModel}
									thinking={currentThinking}
									onThinkingChange={handleSelectThinking}
									supportsAtomicConfig={Boolean(active && atomicConfigSupported)}
									{...(currentServiceTier ? { serviceTier: currentServiceTier } : {})}
									onChangeServiceTier={handleSelectServiceTier}
									canManageProviders={resolvedClientRole === "admin"}
									onConnectProvider={handleConnectProvider}
									preferences={modelPrefs}
									onPreferencesChange={setModelPrefs}
								/>
								<ThinkingEffortPicker value={currentThinking} onChange={handleSelectThinking} reasoningSupported={currentModelMeta?.reasoning} disabled={controlsDisabled} />
							</div>

							<div className="flex flex-wrap items-center gap-1" role="group" aria-label="Conversation tools" data-conversation-tools="">
								{CONVERSATION_TOOL_ITEMS.map((item) => (
									<ConversationToolPill
										key={item.key}
										toolKey={item.key}
										label={item.label}
										description={item.description}
										Icon={item.Icon}
										enabled={Boolean(currentTools[item.key])}
										syncing={Boolean(activeAgentId && effectiveMutationMeta.pendingLanes.has(`agent:${activeAgentId}:conversationTools:${item.key}`))}
										disabled={controlsDisabled}
										onClick={() => handleToggleTool(item.key)}
									/>
								))}

								{running ? (
									<button
										type="button"
										disabled={aborting}
										aria-busy={aborting || undefined}
										onClick={() => { if (!aborting) void runActiveCmd({ type: "abort" }); }}
										aria-label={aborting ? "Stopping response" : "Stop response"}
										data-conversation-abort=""
										data-conversation-aborting={aborting ? "true" : undefined}
										className={cx(ROUND_SUBMIT_BTN, "disabled:opacity-45")}
									>
										<Square size={10} fill="currentColor" stroke="none" aria-hidden="true" />
									</button>
								) : (
									<button
										type="button"
										disabled={!canSend}
										onClick={() => void handleSubmit()}
										aria-label="Send message"
										data-conversation-send=""
										className={cx(ROUND_SUBMIT_BTN, "disabled:cursor-not-allowed disabled:opacity-30")}
									>
										<ArrowUp size={14} strokeWidth={1.85} absoluteStrokeWidth aria-hidden="true" />
									</button>
								)}
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
