import { AppWindow, ArrowUp, Bookmark, Ellipsis, Globe, Pin, Plug, Square, SquarePen } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject } from "react";
import { UI_ICON_STROKE } from "../../components/icons";
import { KubaiConversationHero } from "../../components/KubaiIcons";
import { BUTTON, Callout, cx } from "../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../components/ui-shadcn/dropdown-menu";
import { Popover, PopoverContent } from "../../components/ui-shadcn/popover";
import { copyText } from "../../lib/clipboard";
import { SidebarGlyph } from "../chrome/Chrome";
import { isMenuKey, menuAtPointer, menuBelow, useMenu, type MenuAnchor, type MenuEntry } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import {
	agentLabel,
	isConversationAgent,
	isSpeculativeAgentId,
	nodeHasCapability,
	nodeSupportsConversation,
	PREWARM_DEBOUNCE_MS,
	type AgentThreadState,
	type NodeView,
} from "../client";
import {
	DEFAULT_CONVERSATION_TOOLS,
	sanitize,
	type AgentCommand,
	type AgentInfo,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentThinkingLevel,
	type AgentUIResponse,
	type ClientRole,
	type ConversationTools,
	type ServiceTier,
} from "../contract";
import { EMPTY_AGENT_MUTATION_META, type AgentMutationMeta } from "../optimistic-ledger";
import { actionShortcut, type PageCommands } from "../keys";
import { resolveSlashCommands } from "../slash-commands";
import { useAgentStreamSource, type AgentStreamSource } from "./AgentStreamContext";
import {
	AgentLiveStreamRegion,
	filterUnmatchedOptimisticPrompts,
	JumpToBottomChip,
	UserPromptBubble,
	type OptimisticUserPrompt,
} from "./AgentThreadView";
import { detectAutocompleteTrigger, filterSlashCommands } from "./ComposerDock";
import { ContextTelemetryTrigger, type HudStripPopover } from "./hud/HudBezel";
import { matchCatalogEntry, useModelCatalog } from "./hud/modelCatalogClient";
import { thinkingToChartEffort, type AgentTelemetrySnapshot } from "./hud/types";
import { shortAgo } from "./inbox";
import { SidebarSearch } from "./SidebarSearch";
import {
	findModelMetadata,
	isThinkingLevel,
	loadModelPreferences,
	saveLastSelection,
	type HarnessModelProvider,
	type ModelPreferences,
} from "./modelPreferences";
import { ModelPickerPopover } from "./ModelPickerPopover";
import { agentMark, StatusGlyph, WorkingRing } from "./status";
import { ThinkingEffortPicker } from "./ThinkingEffortPicker";
import { useDelayedPending } from "./useDelayedPending";
import { useLoadMoreScrollAnchor, useStickyScroll } from "./useStickyScroll";
import { groupTranscriptEntries, hasVisibleTranscriptItems } from "./WorklogGroup";

export interface ConversationEntry {
	key: string;
	node: NodeView;
	agent: AgentInfo;
}

export function conversationKey(nodeId: string, agentId: string): string {
	return `${nodeId}\n${agentId}`;
}

export function listConversations(nodes: readonly NodeView[]): ConversationEntry[] {
	const items: ConversationEntry[] = [];
	for (const node of nodes) {
		for (const agent of node.agents ?? []) {
			if (agent.archived || !isConversationAgent(agent)) continue;
			items.push({ key: conversationKey(node.info.id, agent.agentId), node, agent });
		}
	}
	return items.sort((a, b) => {
		if (a.agent.pinned !== b.agent.pinned) return a.agent.pinned ? -1 : 1;
		const aTime = a.agent.updatedAt ?? a.agent.createdAt ?? 0;
		const bTime = b.agent.updatedAt ?? b.agent.createdAt ?? 0;
		return bTime - aTime || a.agent.agentId.localeCompare(b.agent.agentId);
	});
}

// =========================================================================
// Crisp Lucide vector glyphs (unified optical 1.55px stroke)
// =========================================================================

function ComposeGlyph({ className }: { className?: string }) {
	return <SquarePen size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className={className} aria-hidden="true" />;
}

function PinGlyph({ filled = false }: { filled?: boolean }) {
	return <Pin size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth fill={filled ? "currentColor" : "none"} aria-hidden="true" />;
}

function MoreDotsGlyph() {
	return <Ellipsis size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />;
}

function ToolGlyph({ tool }: { tool: keyof ConversationTools }) {
	const common = { size: 13, strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };
	switch (tool) {
		case "memory":
			return <Bookmark {...common} />;
		case "web":
			return <Globe {...common} />;
		case "browser":
			return <AppWindow {...common} />;
		case "mcp":
			return <Plug {...common} />;
	}
}

function SendArrowGlyph() {
	return <ArrowUp size={14} strokeWidth={1.85} absoluteStrokeWidth aria-hidden="true" />;
}

function StopSquareGlyph() {
	return <Square size={10} fill="currentColor" stroke="none" aria-hidden="true" />;
}

const CONVERSATION_TOOL_ITEMS: readonly {
	key: keyof ConversationTools;
	label: string;
	description: string;
}[] = [
	{ key: "memory", label: "Memory", description: "Remember facts and recall across conversations" },
	{ key: "web", label: "Web", description: "Search and fetch web pages" },
	{ key: "browser", label: "Browser", description: "Interact with live web pages in a browser" },
	{ key: "mcp", label: "MCP", description: "Enable configured MCP server tools" },
];

function ConversationToolPill({
	toolKey,
	label,
	description,
	enabled,
	syncing,
	disabled,
	onClick,
}: {
	toolKey: keyof ConversationTools;
	label: string;
	description: string;
	enabled: boolean;
	syncing: boolean;
	disabled: boolean;
	onClick: () => void;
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
			{showHairline && (
				<span
					aria-hidden="true"
					data-conversation-tool-syncing={toolKey}
					className="pika-hairline-sweep pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px]"
				/>
			)}
			<ToolGlyph tool={toolKey} />
			<span>{label}</span>
		</button>
	);
}

// =========================================================================
// Conversations Sidebar (Alma / Cherry Studio style)
// =========================================================================

export interface ConversationsSidebarProps {
	nodes: readonly NodeView[];
	selectedKey?: string;
	isDraft?: boolean;
	darwinDesktop?: boolean;
	onSelect: (key: string) => void;
	onNewConversation: () => void;
	/** Optional read-only thread prefetch callback (`120ms` hover/focus debounced on conversation rows). */
	onPrefetchAgent?: (nodeId: string, agentId: string) => void;
	onTogglePin?: (nodeId: string, agent: AgentInfo) => void;
	onArchive?: (nodeId: string, agent: AgentInfo) => void;
	onDelete?: (nodeId: string, agent: AgentInfo) => void;
	onCollapse?: () => void;
	commands?: MutableRefObject<PageCommands>;
}

export function ConversationsSidebar({
	nodes,
	selectedKey,
	isDraft = false,
	darwinDesktop = false,
	onSelect,
	onNewConversation,
	onPrefetchAgent,
	onTogglePin,
	onArchive,
	onDelete,
	onCollapse,
	commands,
}: ConversationsSidebarProps) {
	const [query, setQuery] = useState("");
	const [searchOpen, setSearchOpen] = useState(false);
	const searchFocusRequested = useRef(false);
	const searchField = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const showSearch = searchOpen || query.length > 0;
	const searchShortcut = actionShortcut("rail.filter");
	const openSearch = useCallback(() => {
		searchFocusRequested.current = true;
		setSearchOpen(true);
		if (searchField.current) {
			searchFocusRequested.current = false;
			searchField.current.focus();
			searchField.current.select();
		}
	}, []);
	useEffect(() => {
		if (showSearch && searchFocusRequested.current && searchField.current) {
			searchFocusRequested.current = false;
			searchField.current.focus();
			searchField.current.select();
		}
	}, [showSearch]);
	useEffect(() => {
		const bag = commands?.current;
		if (!bag) return;
		bag["rail.filter"] = openSearch;
		bag["rail.find"] = openSearch;
		return () => {
			if (bag["rail.filter"] === openSearch) delete bag["rail.filter"];
			if (bag["rail.find"] === openSearch) delete bag["rail.find"];
		};
	}, [commands, openSearch]);
	const rowMenu = useMenu();
	const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const cancelPrefetch = useCallback(() => {
		if (prefetchTimerRef.current !== null) {
			clearTimeout(prefetchTimerRef.current);
			prefetchTimerRef.current = null;
		}
	}, []);
	const schedulePrefetch = useCallback(
		(nodeId: string, agentId: string, connected: boolean) => {
			cancelPrefetch();
			if (!onPrefetchAgent || !connected || isSpeculativeAgentId(agentId)) return;
			prefetchTimerRef.current = setTimeout(() => {
				prefetchTimerRef.current = null;
				onPrefetchAgent(nodeId, agentId);
			}, 120);
		},
		[cancelPrefetch, onPrefetchAgent],
	);
	useEffect(() => cancelPrefetch, [cancelPrefetch]);
	const now = Date.now();
	const conversations = useMemo(() => listConversations(nodes), [nodes]);
	const connectedNodes = useMemo(() => nodes.filter((n) => n.link.kind === "ready"), [nodes]);
	const capableNodes = useMemo(() => connectedNodes.filter(nodeSupportsConversation), [connectedNodes]);
	const legacyOnly = connectedNodes.length > 0 && capableNodes.length === 0;
	const canSpawn = capableNodes.length > 0;
	const multiNode = nodes.length > 1;

	const needle = query.trim().toLowerCase();
	const filtered = useMemo(() => {
		if (!needle) return conversations;
		return conversations.filter((item) => {
			const title = agentLabel(item.agent).toLowerCase();
			return title.includes(needle) || item.node.info.name.toLowerCase().includes(needle);
		});
	}, [conversations, needle]);

	const pinned = useMemo(() => filtered.filter((item) => item.agent.pinned), [filtered]);
	const recents = useMemo(() => filtered.filter((item) => !item.agent.pinned), [filtered]);

	const openConversationMenu = (item: ConversationEntry, anchor: MenuAnchor) => {
		const title = agentLabel(item.agent);
		const items: MenuEntry[] = [
			{ id: "open", label: "Open", icon: "sparkle", run: () => onSelect(item.key) },
			...(onTogglePin
				? [{ id: "pin", label: item.agent.pinned ? "Unpin" : "Pin", icon: "pin" as const, run: () => onTogglePin(item.node.info.id, item.agent) }]
				: []),
			"separator",
			{ id: "copy-session", label: "Copy Session ID", icon: "copy", run: () => void copyText(item.agent.sessionId) },
			...(onArchive || onDelete ? ["separator" as const] : []),
			...(onArchive ? [{ id: "archive", label: "Archive", icon: "fold" as const, run: () => onArchive(item.node.info.id, item.agent) }] : []),
			...(onDelete
				? [{ id: "delete", label: "Delete…", icon: "trash" as const, danger: true, run: () => onDelete(item.node.info.id, item.agent) }]
				: []),
		];
		rowMenu.open({ anchor, items, label: title, attrs: { "data-conversation-context-menu": item.agent.agentId } });
	};

	const renderRow = (item: ConversationEntry) => {
		const active = !isDraft && item.key === selectedKey;
		const isSpeculative = isSpeculativeAgentId(item.agent.agentId);
		const title = agentLabel(item.agent);
		const mark = agentMark(item.agent);
		const ts = item.agent.updatedAt ?? item.agent.createdAt;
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
					onMouseEnter={() => schedulePrefetch(item.node.info.id, item.agent.agentId, item.node.link.kind === "ready")}
					onMouseLeave={cancelPrefetch}
					onFocus={() => schedulePrefetch(item.node.info.id, item.agent.agentId, item.node.link.kind === "ready")}
					onBlur={cancelPrefetch}
					onKeyDown={(event) => {
						if (isSpeculative || !isMenuKey(event)) return;
						event.preventDefault();
						event.stopPropagation();
						openConversationMenu(item, menuBelow(event.currentTarget).anchor);
					}}
					className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 pr-8 text-left ws-nav-row"
				>
					<StatusGlyph mark={mark} size={11} />
					<span className={cx("min-w-0 flex-1 truncate text-[13px]", active ? "font-medium text-ink" : "text-muted group-hover:text-ink")}>
						{title}
					</span>
					{multiNode && (
						<span className="shrink-0 rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 text-[11px] text-subtle group-focus-within:hidden group-hover:hidden">
							{item.node.info.name}
						</span>
					)}
					{ts !== undefined && (
						<span className="shrink-0 text-[11px] text-subtle tnum group-focus-within:hidden group-hover:hidden">
							{shortAgo(ts, now)}
						</span>
					)}
				</button>
				{!isSpeculative && (onTogglePin || onArchive || onDelete) && (
					<div className="pointer-events-none absolute inset-y-0 right-1.5 flex items-center opacity-0 transition-opacity duration-[120ms] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
						<DropdownMenu modal={false}>
							<DropdownMenuTrigger
								type="button"
								aria-label={`Actions for ${title}`}
								data-conversation-row-menu={item.agent.agentId}
								className="flex size-[22px] items-center justify-center rounded-[4px] ws-ghost"
							>
								<MoreDotsGlyph />
							</DropdownMenuTrigger>
							<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[152px]">
								{onTogglePin && (
									<DropdownMenuItem onClick={() => onTogglePin(item.node.info.id, item.agent)}>
										{item.agent.pinned ? "Unpin" : "Pin"}
									</DropdownMenuItem>
								)}
								{onArchive && (
									<DropdownMenuItem onClick={() => onArchive(item.node.info.id, item.agent)}>
										Archive
									</DropdownMenuItem>
								)}
								{onDelete && (
									<>
										<DropdownMenuSeparator />
										<DropdownMenuItem variant="destructive" onClick={() => onDelete(item.node.info.id, item.agent)}>
											Delete
										</DropdownMenuItem>
									</>
								)}
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				)}
			</li>
		);
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-conversations-sidebar="">
			<div
				className={cx("flex h-10 shrink-0 items-center gap-1 pr-2", darwinDesktop ? "pl-7" : "pl-2.5")}
				data-conversations-header=""
				{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
			>
				<h2 className="truncate text-[14px] font-semibold tracking-[-0.015em] text-ink">Conversations</h2>
				{onCollapse && (
					<button
						type="button"
						className="ml-auto flex size-7 shrink-0 items-center justify-center rounded-[4px] ws-ghost"
						aria-label="Hide sidebar"
						aria-pressed={true}
						onClick={onCollapse}
						{...tip("Hide sidebar", "sidebar.left")}
						data-toggle-rail=""
					>
						<SidebarGlyph open />
					</button>
				)}
			</div>

			<SidebarSearch
				inputRef={searchField}
				open={searchOpen}
				value={query}
				onChange={setQuery}
				onOpen={openSearch}
				onClose={() => setSearchOpen(false)}
				onArrowDown={() => listRef.current?.querySelector<HTMLElement>("[data-conversation-row]")?.focus()}
				placeholder="Search conversations…"
				ariaLabel="Search conversations"
				tooltip="Search conversations"
				tooltipAction="rail.filter"
				{...(searchShortcut ? { shortcut: searchShortcut } : {})}
				toggleAttrs={{ "data-conversations-search-toggle": "", "data-rail-filter-toggle": "" }}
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
					<ComposeGlyph className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" />
					<span className="min-w-0 flex-1 truncate">New Conversation</span>
				</button>

				{legacyOnly && (
					<p
						role="status"
						data-conversation-capability-notice=""
						className="rounded-[4px] border border-[var(--ws-line,var(--color-line))] p-2.5 text-[11px] leading-[1.45] text-muted"
					>
						Update <code className="font-mono text-[11px] text-ink">pika-node</code> on{" "}
						{connectedNodes.map((n) => n.info.name).join(", ")} to start repo-less Conversations.
					</p>
				)}

				{connectedNodes.length === 0 && (
					<p
						role="status"
						data-conversation-no-nodes=""
						className="px-1.5 py-1 text-[12px] text-subtle"
					>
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

				{pinned.length > 0 && (
					<section aria-label="Pinned conversations" data-conversations-section="pinned" className="overflow-hidden ws-card">
						<div className="flex h-7 items-center gap-1.5 px-2 text-[11px] font-medium text-subtle">
							<PinGlyph filled />
							<span className="flex-1">Pinned</span>
							<span className="tnum">{pinned.length}</span>
						</div>
						<ul className="space-y-0.5 p-1">{pinned.map(renderRow)}</ul>
					</section>
				)}

				{recents.length > 0 && (
					<section aria-label="Recent conversations" data-conversations-section="recents" className="overflow-hidden ws-card">
						<div className="flex h-7 items-center gap-1.5 px-2 text-[11px] font-medium text-subtle">
							<span className="flex-1">Recents</span>
							<span className="tnum">{recents.length}</span>
						</div>
						<ul className="space-y-0.5 p-1">{recents.map(renderRow)}</ul>
					</section>
				)}
			</div>
			{rowMenu.menu}
		</div>
	);
}

// =========================================================================
// Conversation Canvas (Alma / Cherry Studio style — zero code/git/mode chrome)
// =========================================================================

export interface ConversationCanvasProps {
	nodes: readonly NodeView[];
	/** Currently active Conversation (undefined when composing a fresh Draft Conversation). */
	active?: ConversationEntry;
	thread?: AgentThreadState;
	/** Fallback single-node provider catalog (used when `providersByNode` is not provided). */
	providers?: readonly HarnessModelProvider[];
	/** Per-node provider catalogs so multi-node drafts & switches always target the selected node. */
	providersByNode?: ReadonlyMap<string, readonly HarnessModelProvider[]>;
	/** Fallback single-node client role (used when `clientRoleOf` is not provided). */
	clientRole?: ClientRole;
	/** Per-node client role resolver for multi-node Conversations. */
	clientRoleOf?: (nodeId: string) => ClientRole | undefined;
	onConnectProvider?: (providerId?: string, nodeId?: string) => void;
	/** Called when the user sends the first prompt from a Draft Conversation. */
	onSpawnConversation: (
		nodeId: string,
		input: {
			message: string;
			provider?: string;
			model?: string;
			thinking?: AgentThinkingLevel;
			serviceTier?: ServiceTier;
			conversationTools: ConversationTools;
		},
	) => Promise<void>;
	/** Optional Service Tier update handler (`standard` | `fast` | `flex`) for active Conversations. */
	onChangeServiceTier?: (nodeId: string, agentId: string, tier: ServiceTier) => void | Promise<void>;
	/** Single-tool optimistic toggle computed against latest projected `conversationTools` (`NodesClient.toggleConversationTool`). */
	onToggleTool?: (nodeId: string, agentId: string, tool: keyof ConversationTools) => Promise<void>;
	/** Called when the user toggles a live `conversationTools` switch on an active Conversation (fallback when `onToggleTool` is omitted). */
	onUpdateTools: (nodeId: string, agentId: string, tools: ConversationTools) => Promise<void>;
	/** Optional pre-resolved 3-tier slash commands for `/` autocomplete. */
	availableCommands?: readonly AgentSlashCommand[];
	/** Optional 3-tier command resolver scoped by `(nodeId, agentId)` (handles multi-node drafts cleanly). */
	resolveCommands?: (nodeId: string, agentId: string | undefined) => readonly AgentSlashCommand[];
	/** Per-agent optimistic mutation metadata from `NodesClient`'s `OptimisticLedger`. */
	mutationMeta?: AgentMutationMeta;
	onAttach: (nodeId: string, agentId: string) => void;
	onDetach: (nodeId: string, agentId: string) => void;
	onLoadMore?: (nodeId: string, agentId: string, beforeEntryId: string) => Promise<void>;
	onReadEntry?: (nodeId: string, agentId: string, entryId: string) => Promise<string>;
	onCommand: (nodeId: string, agentId: string, command: AgentCommand) => Promise<void>;
	/** Silent typing-triggered pre-warm callback for hibernated Conversations (Locked Decision #1). */
	onPrewarm?: (nodeId: string, agentId: string) => void;
	/** Optional override for `"agent.atomic_config"` capability (defaults to `active.node` welcome capabilities). */
	supportsAtomicConfig?: boolean;
	onRespond: (nodeId: string, agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop: (nodeId: string, agentId: string, signal?: AgentSignal) => Promise<void>;
	onTogglePin?: (nodeId: string, agent: AgentInfo) => void;
	onArchive?: (nodeId: string, agent: AgentInfo) => void;
	onDelete?: (nodeId: string, agent: AgentInfo) => void;
	/** Optional isolated stream store source (`NodesClient`); falls back to `AgentStreamContext` / `WorkspaceRuntime` / static `thread` props. */
	streamSource?: AgentStreamSource | null;
	/** True when `onCommand` persists optimistic prompts in `NodesClient` (`AgentThreadState.optimisticPrompts`). */
	storeOwnedOptimistic?: boolean;
}

export function ConversationCanvas({
	nodes,
	active,
	thread,
	providers = [],
	providersByNode,
	clientRole,
	clientRoleOf,
	onConnectProvider,
	onSpawnConversation,
	onChangeServiceTier,
	onToggleTool,
	onUpdateTools,
	availableCommands,
	resolveCommands,
	mutationMeta,
	onAttach,
	onDetach,
	onLoadMore,
	onReadEntry,
	onCommand,
	onPrewarm,
	supportsAtomicConfig,
	onRespond,
	onStop,
	onTogglePin,
	onArchive,
	onDelete,
	streamSource,
	storeOwnedOptimistic = false,
}: ConversationCanvasProps) {
	const resolvedStreamSource = useAgentStreamSource(streamSource);
	const connectedNodes = useMemo(() => nodes.filter((n) => n.link.kind === "ready"), [nodes]);
	const capableNodes = useMemo(() => connectedNodes.filter(nodeSupportsConversation), [connectedNodes]);
	const legacyOnly = connectedNodes.length > 0 && capableNodes.length === 0;

	const [draftNodeId, setDraftNodeId] = useState<string>(() => capableNodes[0]?.info.id ?? "");
	const [draftTools, setDraftTools] = useState<ConversationTools>(() => ({ ...DEFAULT_CONVERSATION_TOOLS }));
	const [modelPrefs, setModelPrefs] = useState<ModelPreferences>(() => loadModelPreferences());
	const [draftProvider, setDraftProvider] = useState<string | undefined>(() => modelPrefs.lastModel?.provider);
	const [draftModelId, setDraftModelId] = useState<string | undefined>(() => modelPrefs.lastModel?.modelId);
	const [draftThinking, setDraftThinking] = useState<AgentThinkingLevel | undefined>(() =>
		isThinkingLevel(modelPrefs.lastThinking) ? modelPrefs.lastThinking : "medium",
	);
	const [draftServiceTier, setDraftServiceTier] = useState<ServiceTier | undefined>(() => modelPrefs.lastServiceTier);
	const [message, setMessage] = useState("");
	const [caret, setCaret] = useState(0);
	const [autocompleteIndex, setAutocompleteIndex] = useState(0);
	const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
	const [hudPopover, setHudPopover] = useState<HudStripPopover>(null);
	const [modelPickerOpen, setModelPickerOpen] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [loadingEntries, setLoadingEntries] = useState<ReadonlySet<string>>(() => new Set());
	const [localOptimisticPrompts, setLocalOptimisticPrompts] = useState<OptimisticUserPrompt[]>([]);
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

	// Keep draft target node synced to an available capable node.
	useEffect(() => {
		if (capableNodes.length === 0) {
			setDraftNodeId("");
			return;
		}
		if (!capableNodes.some((n) => n.info.id === draftNodeId)) {
			setDraftNodeId(capableNodes[0]!.info.id);
		}
	}, [capableNodes, draftNodeId]);

	const activeNodeId = active?.node.info.id;
	const activeAgentId = active?.agent.agentId;
	const isSpeculativeActive = Boolean(activeAgentId && isSpeculativeAgentId(activeAgentId));
	const activeConnected = active ? active.node.link.kind === "ready" : capableNodes.length > 0;
	const usesStoreOptimistic = thread?.optimisticPrompts !== undefined || storeOwnedOptimistic;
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
		() =>
			onConnectProvider
				? (providerId?: string) => onConnectProvider(providerId, effectiveNodeId || undefined)
				: undefined,
		[onConnectProvider, effectiveNodeId],
	);

	const attachConversation = useEffectEvent((nodeId: string, agentId: string) => onAttach(nodeId, agentId));
	const detachConversation = useEffectEvent((nodeId: string, agentId: string) => onDetach(nodeId, agentId));
	useEffect(() => {
		if (!activeNodeId || !activeAgentId || !activeConnected || isSpeculativeActive) return;
		attachConversation(activeNodeId, activeAgentId);
		return () => detachConversation(activeNodeId, activeAgentId);
	}, [activeNodeId, activeAgentId, activeConnected, isSpeculativeActive]);

	useEffect(() => {
		const prevId = prevActiveIdRef.current;
		prevActiveIdRef.current = activeAgentId;
		const prevWasSpec = isSpeculativeAgentId(prevId);
		if (!prevWasSpec) {
			setError(undefined);
		}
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
							: [
									...prev,
									{
										id: pending.id,
										agentId: activeAgentId,
										text: pending.text,
										imageCount: 0,
										baselineLastEntryId: null,
										waking: true,
										settled: true,
									},
								],
					);
				}
			}
			if (!prevWasSpec && prevId !== undefined) {
				setLocalOptimisticPrompts([]);
			}
		} else {
			if (!prevWasSpec) {
				activePendingForSeqRef.current = null;
			}
			setLocalOptimisticPrompts([]);
		}
	}, [activeNodeId, activeAgentId, usesStoreOptimistic]);

	const entries = thread?.entries ?? [];
	const fallbackStreamingMessages = thread?.streamingMessages ?? [];
	const fallbackBashExecutions = thread?.bashExecutions ?? [];
	const notices = thread?.notices ?? [];
	const pendingRequests = useMemo(() => active?.agent.pendingRequests ?? [], [active?.agent.pendingRequests]);
	const resolvedApprovals = useMemo(() => thread?.resolvedApprovals ?? [], [thread?.resolvedApprovals]);
	const grouped = useMemo(() => groupTranscriptEntries(entries), [entries]);
	const hasVisibleEntries = useMemo(() => hasVisibleTranscriptItems(grouped), [grouped]);
	const activeOptimisticSource = usesStoreOptimistic ? (thread?.optimisticPrompts ?? []) : localOptimisticPrompts;
	const visibleOptimisticPrompts = useMemo(
		() => filterUnmatchedOptimisticPrompts(activeOptimisticSource, activeAgentId, entries),
		[activeOptimisticSource, activeAgentId, entries],
	);

	const effectiveNode = useMemo(
		() => (effectiveNodeId ? nodes.find((n) => n.info.id === effectiveNodeId) : undefined),
		[effectiveNodeId, nodes],
	);
	const effectiveMutationMeta =
		mutationMeta ??
		(activeAgentId ? active?.node.agentMutationMeta?.get(activeAgentId) : undefined) ??
		EMPTY_AGENT_MUTATION_META;
	const resolvedSlashCommands = useMemo(() => {
		if (availableCommands && availableCommands.length > 0) return availableCommands;
		if (resolveCommands && effectiveNodeId) return resolveCommands(effectiveNodeId, activeAgentId);
		return resolveSlashCommands(
			"conversation",
			thread?.availableCommands ?? thread?.lastKnownCommands,
			effectiveNode?.learnedCommands?.conversation,
		);
	}, [
		activeAgentId,
		availableCommands,
		effectiveNode?.learnedCommands?.conversation,
		effectiveNodeId,
		resolveCommands,
		thread?.availableCommands,
		thread?.lastKnownCommands,
	]);

	const effectiveCaret = Math.min(caret, message.length);
	const slashTrigger = useMemo(() => {
		const detected = detectAutocompleteTrigger(message, effectiveCaret);
		return detected?.kind === "slash" ? detected : null;
	}, [effectiveCaret, message]);
	const slashTriggerKey = slashTrigger ? `slash:${slashTrigger.start}:${slashTrigger.query}` : null;
	const slashSuggestions = useMemo(() => {
		if (!slashTrigger || resolvedSlashCommands.length === 0) return [];
		return filterSlashCommands(slashTrigger.query, resolvedSlashCommands);
	}, [resolvedSlashCommands, slashTrigger]);
	const composerDisabled = !active && capableNodes.length === 0;
	const slashOpen = Boolean(
		slashTrigger && slashSuggestions.length > 0 && slashTriggerKey !== dismissedTriggerKey && !composerDisabled,
	);
	const activeSlashIndex = slashSuggestions.length > 0 ? Math.min(autocompleteIndex, slashSuggestions.length - 1) : 0;

	const applySlashAutocomplete = (index: number) => {
		if (!slashTrigger) return;
		const picked = slashSuggestions[index];
		if (!picked) return;
		const insertion = `/${picked.name.replace(/^\/+/, "")} `;
		const nextText = `${message.slice(0, slashTrigger.start)}${insertion}${message.slice(slashTrigger.end)}`;
		const nextCaret = slashTrigger.start + insertion.length;
		setMessage(nextText);
		setCaret(nextCaret);
		setAutocompleteIndex(0);
		setDismissedTriggerKey(null);
		queueMicrotask(() => {
			const el = textareaRef.current;
			if (!el) return;
			el.focus();
			el.setSelectionRange(nextCaret, nextCaret);
		});
	};

	useEffect(() => {
		if (usesStoreOptimistic || localOptimisticPrompts.length === 0) return;
		if (visibleOptimisticPrompts.length < localOptimisticPrompts.length) {
			setLocalOptimisticPrompts(visibleOptimisticPrompts);
		}
	}, [localOptimisticPrompts.length, usesStoreOptimistic, visibleOptimisticPrompts]);

	const showLoadingMore = useDelayedPending(loadingMore);
	const showDraftPendingStatus = useDelayedPending(Boolean(!active && draftPending), { showDelayMs: 200, minHoldMs: 300 });
	const stableConversationKey = active
		? thread?.speculativeNonce
			? `${active.node.info.id}:spec:${thread.speculativeNonce}`
			: `${active.node.info.id}:${active.agent.agentId}`
		: null;
	const anchorThreadKey =
		activeNodeId && activeAgentId
			? thread?.speculativeNonce
				? `${activeNodeId}:spec:${thread.speculativeNonce}`
				: `${activeNodeId}:${activeAgentId}:${thread?.sessionId ?? active?.agent.sessionId ?? ""}`
			: null;
	useLoadMoreScrollAnchor(scrollRef, entries[0]?.id ?? null, entries.length, anchorThreadKey);
	const { isDetached, hasUnread, scrollToBottom, onContentMutate } = useStickyScroll({
		scrollRef,
		contentRef,
		threadKey: stableConversationKey,
		enabled: Boolean(stableConversationKey),
	});

	const prevTranscriptRef = useRef<{ key: string | null; count: number }>({ key: null, count: 0 });
	useEffect(() => {
		const nextCount = grouped.length + visibleOptimisticPrompts.length + pendingRequests.length + resolvedApprovals.length;
		if (prevTranscriptRef.current.key === anchorThreadKey && nextCount > prevTranscriptRef.current.count) {
			onContentMutate();
		}
		prevTranscriptRef.current = { key: anchorThreadKey, count: nextCount };
	}, [
		anchorThreadKey,
		grouped.length,
		onContentMutate,
		pendingRequests.length,
		resolvedApprovals.length,
		visibleOptimisticPrompts.length,
	]);

	const runState = thread?.runState ?? active?.agent.runState ?? "idle";
	const running = active !== undefined && (runState === "running" || runState === "waiting_approval" || runState === "queued");
	const interrupted = active !== undefined && (runState === "interrupted" || Boolean(thread?.hostExit));
	const canPrewarm = Boolean(
		active &&
			activeConnected &&
			!isSpeculativeActive &&
			!active.agent.archived &&
			runState === "hibernated" &&
			onPrewarm,
	);
	const atomicConfigSupported = supportsAtomicConfig ?? nodeHasCapability(active?.node, "agent.atomic_config");
	const hasDraftMessage = message.trim().length > 0;

	const firePrewarm = useEffectEvent(() => {
		if (activeNodeId && activeAgentId) onPrewarm?.(activeNodeId, activeAgentId);
	});
	const prewarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const prevHasDraftRef = useRef(false);
	const prevPrewarmScopeRef = useRef<string | undefined>(activeNodeId && activeAgentId ? `${activeNodeId}:${activeAgentId}` : undefined);

	const cancelPrewarmTimer = useCallback(() => {
		if (prewarmTimerRef.current !== null) {
			clearTimeout(prewarmTimerRef.current);
			prewarmTimerRef.current = null;
		}
	}, []);

	const prewarmScopeKey = activeNodeId && activeAgentId ? `${activeNodeId}:${activeAgentId}` : undefined;
	useEffect(() => {
		if (prevPrewarmScopeRef.current !== prewarmScopeKey) {
			prevPrewarmScopeRef.current = prewarmScopeKey;
			cancelPrewarmTimer();
			prevHasDraftRef.current = hasDraftMessage;
			return;
		}
		const wasNonEmpty = prevHasDraftRef.current;
		prevHasDraftRef.current = hasDraftMessage;
		if (!canPrewarm || composerDisabled || !hasDraftMessage) {
			cancelPrewarmTimer();
			return;
		}
		if (!wasNonEmpty && prewarmTimerRef.current === null) {
			prewarmTimerRef.current = setTimeout(() => {
				prewarmTimerRef.current = null;
				firePrewarm();
			}, PREWARM_DEBOUNCE_MS);
		}
	}, [canPrewarm, cancelPrewarmTimer, composerDisabled, hasDraftMessage, prewarmScopeKey]);

	useEffect(() => () => cancelPrewarmTimer(), [cancelPrewarmTimer]);
	const attaching = Boolean(
		active &&
			activeConnected &&
			!isSpeculativeActive &&
			thread?.speculativePhase === undefined &&
			runState !== "hibernated" &&
			(thread === undefined || thread.hydrationState === "loading"),
	);
	const compacting = Boolean(thread?.compacting || effectiveMutationMeta.compactingSince);
	const aborting = Boolean(effectiveMutationMeta.abortingSince);

	const currentProvider = active ? active.agent.provider : draftProvider;
	const currentModelId = active ? active.agent.model : draftModelId;
	const currentThinking: AgentThinkingLevel | undefined = active
		? isThinkingLevel(active.agent.thinking)
			? active.agent.thinking
			: undefined
		: draftThinking;
	const currentServiceTier: ServiceTier | undefined = active ? active.agent.serviceTier : draftServiceTier;
	const currentModelMeta = useMemo(
		() => (currentProvider && currentModelId ? findModelMetadata(resolvedProviders, currentProvider, currentModelId) : undefined),
		[resolvedProviders, currentProvider, currentModelId],
	);
	const threadHudMeta = thread as (AgentThreadState & { telemetry?: AgentTelemetrySnapshot }) | undefined;
	const fallbackTelemetry = threadHudMeta?.telemetry ?? active?.agent.telemetry;
	const fallbackContextUsage = active?.agent.contextUsage;
	const catalog = useModelCatalog(Boolean(modelPickerOpen || hudPopover !== null || fallbackTelemetry?.usage));
	const activeCatalogModel = useMemo(
		() => matchCatalogEntry(catalog.models, currentProvider, currentModelId),
		[catalog.models, currentModelId, currentProvider],
	);
	const effectiveServiceTier: ServiceTier = useMemo(() => {
		const candidate = currentServiceTier ?? "standard";
		if (!activeCatalogModel) return candidate;
		return activeCatalogModel.tiers.includes(candidate) ? candidate : "standard";
	}, [activeCatalogModel, currentServiceTier]);
	const chartEffort = thinkingToChartEffort(currentThinking);
	const hudStreamTarget = useMemo(
		() =>
			active && resolvedStreamSource
				? { source: resolvedStreamSource, node: active.node.info.id, agentId: active.agent.agentId }
				: null,
		[active, resolvedStreamSource],
	);

	// Close open top-strip telemetry popovers when switching conversations.
	useEffect(() => {
		setHudPopover(null);
	}, [activeNodeId, activeAgentId]);

	// Read back authoritative `AgentInfo.conversationTools` when attached to an active Conversation.
	const currentTools: ConversationTools = active
		? (active.agent.conversationTools ?? DEFAULT_CONVERSATION_TOOLS)
		: draftTools;

	const runActiveCmd = useCallback(
		async (command: AgentCommand) => {
			if (!activeNodeId || !activeAgentId) return;
			setError(undefined);
			try {
				await onCommand(activeNodeId, activeAgentId, command);
			} catch (failure) {
				setError(failure instanceof Error ? failure.message : String(failure));
			}
		},
		[activeAgentId, activeNodeId, onCommand],
	);

	const handleForkEntry = useCallback(
		(entryId: string) => {
			void runActiveCmd({ type: "fork", entryId });
		},
		[runActiveCmd],
	);

	const handleNavigateTreeEntry = useCallback(
		(targetId: string) => {
			void runActiveCmd({ type: "navigate_tree", targetId });
		},
		[runActiveCmd],
	);

	const handleStreamMutate = useCallback(() => {
		onContentMutate();
	}, [onContentMutate]);

	const handleRespondApproval = useCallback(
		(requestId: string, response: AgentUIResponse) => {
			if (!activeNodeId || !activeAgentId) return Promise.resolve();
			return onRespond(activeNodeId, activeAgentId, requestId, response);
		},
		[activeAgentId, activeNodeId, onRespond],
	);

	const handleSelectModel = (
		nextProvider: string,
		nextModelId: string,
		nextServiceTier?: ServiceTier,
		nextThinking?: AgentThinkingLevel,
	) => {
		const includeTier = nextServiceTier !== undefined && nextServiceTier !== (currentServiceTier ?? "standard");
		const includeThinking = Boolean(active && atomicConfigSupported && nextThinking !== undefined);
		setModelPrefs((current) =>
			saveLastSelection(
				{
					provider: nextProvider,
					modelId: nextModelId,
					...(includeTier ? { serviceTier: nextServiceTier } : {}),
					...(nextThinking !== undefined ? { thinking: nextThinking } : {}),
				},
				current,
			),
		);
		if (active) {
			void runActiveCmd({
				type: "set_model",
				provider: nextProvider,
				modelId: nextModelId,
				...(includeTier ? { serviceTier: nextServiceTier } : {}),
				...(includeThinking ? { thinking: nextThinking } : {}),
			});
			if (!includeThinking && nextThinking !== undefined) {
				void runActiveCmd({ type: "set_thinking_level", level: nextThinking });
			}
		} else {
			setDraftProvider(nextProvider);
			setDraftModelId(nextModelId);
			if (nextServiceTier) setDraftServiceTier(nextServiceTier);
			if (nextThinking) setDraftThinking(nextThinking);
		}
	};

	const handleSelectThinking = (level: AgentThinkingLevel) => {
		setModelPrefs((current) => saveLastSelection({ thinking: level }, current));
		if (active) {
			void runActiveCmd({ type: "set_thinking_level", level });
		} else {
			setDraftThinking(level);
		}
	};

	const handleSelectServiceTier = (tier: ServiceTier) => {
		setModelPrefs((current) => saveLastSelection({ serviceTier: tier }, current));
		if (active) {
			if (onChangeServiceTier) {
				setError(undefined);
				void Promise.resolve(onChangeServiceTier(active.node.info.id, active.agent.agentId, tier)).catch((failure) => {
					setError(failure instanceof Error ? failure.message : String(failure));
				});
			}
		} else {
			setDraftServiceTier(tier);
		}
	};

	const handleToggleTool = (key: keyof ConversationTools) => {
		setError(undefined);
		if (!active) {
			setDraftTools((prev) => ({ ...prev, [key]: !prev[key] }));
			return;
		}
		if (!activeConnected) return;
		const req = onToggleTool
			? onToggleTool(active.node.info.id, active.agent.agentId, key)
			: onUpdateTools(active.node.info.id, active.agent.agentId, { ...currentTools, [key]: !currentTools[key] });
		void req.catch((failure) => {
			setError(failure instanceof Error ? failure.message : String(failure));
		});
	};

	const handleSubmit = async () => {
		const trimmed = message.trim();
		if (!trimmed) return;
		cancelPrewarmTimer();
		setError(undefined);
		if (!active) {
			if (draftPending) return;
			const targetNode = effectiveNodeId;
			if (!targetNode) return;
			const draftOptId = `cdraft-${Date.now()}-${++configSeqRef.current}`;
			const spawnSeq = ++draftSpawnSeqRef.current;
			activePendingForSeqRef.current = null;
			// Clear immediately at t = 0ms and render speculative bubble + delayed status until live thread mounts.
			setMessage("");
			setCaret(0);
			setDismissedTriggerKey(null);
			const nextPending = { id: draftOptId, text: trimmed };
			draftPendingRef.current = nextPending;
			setDraftPending(nextPending);
			try {
				await onSpawnConversation(targetNode, {
					message: trimmed,
					...(draftProvider ? { provider: draftProvider } : {}),
					...(draftModelId ? { model: draftModelId } : {}),
					...(draftThinking ? { thinking: draftThinking } : {}),
					...(draftServiceTier ? { serviceTier: draftServiceTier } : {}),
					conversationTools: draftTools,
				});
			} catch (failure) {
				if (draftPendingRef.current?.id === draftOptId) {
					draftPendingRef.current = null;
					setDraftPending(null);
				}
				// Guard rollback restoration so a failed spawn NEVER injects draft text/error/focus into another conversation the user switched to mid-spawn.
				const currentActive = prevActiveIdRef.current;
				const bound = activePendingForSeqRef.current as { seq: number; pendingId: string } | null;
				const stillOwnsView =
					draftSpawnSeqRef.current === spawnSeq &&
					(currentActive === undefined || (bound !== null && bound.seq === spawnSeq && currentActive === bound.pendingId));
				if (stillOwnsView) {
					setMessage((cur) => (cur === "" ? trimmed : cur));
					setError(failure instanceof Error ? failure.message : String(failure));
					queueMicrotask(() => textareaRef.current?.focus());
				}
			}
			return;
		}

		if (!activeConnected) return;
		const targetAgentId = active.agent.agentId;
		const isSlashCommand = trimmed.startsWith("/");
		const localOptId =
			!usesStoreOptimistic && !isSlashCommand ? `copt-${Date.now()}-${++configSeqRef.current}` : undefined;
		if (localOptId) {
			setLocalOptimisticPrompts((prev) => [
				...prev,
				{
					id: localOptId,
					agentId: targetAgentId,
					text: trimmed,
					imageCount: 0,
					baselineLastEntryId: entries.at(-1)?.id ?? null,
					waking:
						runState === "hibernated" ||
						runState === "interrupted" ||
						runState === "queued" ||
						thread?.speculativePhase !== undefined,
					settled: false,
				},
			]);
		}
		if (!isSlashCommand) {
			onContentMutate({ forcePin: true });
		}
		setMessage("");
		setCaret(0);
		setDismissedTriggerKey(null);
		try {
			await onCommand(active.node.info.id, targetAgentId, {
				type: running ? "steer" : "prompt",
				message: trimmed,
			});
			if (localOptId) {
				setLocalOptimisticPrompts((prev) => prev.map((item) => (item.id === localOptId ? { ...item, settled: true } : item)));
			}
		} catch (failure) {
			if (localOptId) {
				setLocalOptimisticPrompts((prev) => prev.filter((item) => item.id !== localOptId));
			}
			if (prevActiveIdRef.current === targetAgentId) {
				setMessage((cur) => (cur === "" ? trimmed : cur));
				setError(failure instanceof Error ? failure.message : String(failure));
			}
		}
	};

	const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (slashOpen) {
			if (event.key === "ArrowDown") {
				event.preventDefault();
				setAutocompleteIndex((current) => (current + 1) % slashSuggestions.length);
				return;
			}
			if (event.key === "ArrowUp") {
				event.preventDefault();
				setAutocompleteIndex((current) => (current - 1 + slashSuggestions.length) % slashSuggestions.length);
				return;
			}
			if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
				if (composingRef.current || event.nativeEvent.isComposing) return;
				if (event.key === "Enter") {
					const picked = slashSuggestions[activeSlashIndex];
					if (picked && message.trim().toLowerCase() === `/${picked.name.replace(/^\/+/, "").toLowerCase()}`) {
						event.preventDefault();
						setDismissedTriggerKey(slashTriggerKey);
						void handleSubmit();
						return;
					}
				}
				event.preventDefault();
				applySlashAutocomplete(activeSlashIndex);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setDismissedTriggerKey(slashTriggerKey);
				return;
			}
		}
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

	const handleLoadMore = async () => {
		if (!active || !onLoadMore || !entries[0] || loadingMore) return;
		setLoadingMore(true);
		setError(undefined);
		try {
			await onLoadMore(active.node.info.id, active.agent.agentId, entries[0].id);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			setLoadingMore(false);
		}
	};

	const handleReadEntry = useCallback(
		async (entryId: string) => {
			if (!activeNodeId || !activeAgentId || !onReadEntry) return;
			let alreadyLoading = false;
			setLoadingEntries((prev) => {
				if (prev.has(entryId)) {
					alreadyLoading = true;
					return prev;
				}
				return new Set(prev).add(entryId);
			});
			if (alreadyLoading) return;
			try {
				await onReadEntry(activeNodeId, activeAgentId, entryId);
			} catch (failure) {
				setError(failure instanceof Error ? failure.message : String(failure));
			} finally {
				setLoadingEntries((prev) => {
					const next = new Set(prev);
					next.delete(entryId);
					return next;
				});
			}
		},
		[activeAgentId, activeNodeId, onReadEntry],
	);

	const handleReadEntryAction = useMemo(
		() => (onReadEntry ? (id: string) => void handleReadEntry(id) : undefined),
		[handleReadEntry, onReadEntry],
	);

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
					<h1 className="truncate text-[14px] font-semibold text-ink" data-conversation-title="">
						{title}
					</h1>
					{active && nodes.length > 1 && (
						<span className="shrink-0 rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 text-[11px] text-subtle">
							{active.node.info.name}
						</span>
					)}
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
								{capableNodes.map((n) => (
									<option key={n.info.id} value={n.info.id}>
										{n.info.name}
									</option>
								))}
							</select>
						</label>
					)}

					{active && !isSpeculativeActive && (
						<DropdownMenu modal={false}>
							<DropdownMenuTrigger
								type="button"
								aria-label="Conversation actions"
								data-conversation-overflow=""
								className="inline-flex size-7 items-center justify-center rounded-[6px] ws-ghost"
							>
								<MoreDotsGlyph />
							</DropdownMenuTrigger>
							<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[168px]">
								{onTogglePin && (
									<DropdownMenuItem onClick={() => onTogglePin(active.node.info.id, active.agent)}>
										{active.agent.pinned ? "Unpin" : "Pin"}
									</DropdownMenuItem>
								)}
								<DropdownMenuItem
									disabled={!activeConnected || compacting}
									onClick={() => void runActiveCmd({ type: "compact" })}
								>
									{compacting ? "Compacting…" : "Compact"}
								</DropdownMenuItem>
								{onArchive && (
									<DropdownMenuItem onClick={() => onArchive(active.node.info.id, active.agent)}>
										Archive
									</DropdownMenuItem>
								)}
								{(running || onDelete) && <DropdownMenuSeparator />}
								{running && (
									<DropdownMenuItem
										variant="destructive"
										disabled={!activeConnected}
										onClick={() => void onStop(active.node.info.id, active.agent.agentId, "SIGTERM")}
									>
										Stop process
									</DropdownMenuItem>
								)}
								{onDelete && (
									<DropdownMenuItem variant="destructive" onClick={() => onDelete(active.node.info.id, active.agent)}>
										Delete
									</DropdownMenuItem>
								)}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</div>
			</header>

			{interrupted && (
				<div className="shrink-0 px-5 pb-2" data-conversation-interrupted="">
					<div className="mx-auto w-full max-w-[760px]">
						<Callout tone="red" title="Conversation worker exited unexpectedly">
							<div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
								<span>Send a message or click Continue to resume.</span>
								<button
									type="button"
									disabled={!activeConnected}
									onClick={() => void runActiveCmd({ type: "prompt", message: "Continue" })}
									className={cx(BUTTON.primary, "h-7 px-3 text-[12px]")}
								>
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
									<UserPromptBubble
										key={draftPending.id}
										surfaceId={draftPending.id}
										text={draftPending.text}
										imageCount={0}
										optimistic
										surface="conversation"
										connected={activeConnected}
									/>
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
									<div className="flex justify-center">
										<button
											type="button"
											disabled={!activeConnected || loadingMore}
											onClick={() => void handleLoadMore()}
											className={cx(BUTTON.secondary, "inline-flex h-7 items-center gap-1.5 px-3 text-[12px]")}
										>
											{showLoadingMore && <WorkingRing size={11} />}
											<span>{showLoadingMore ? "Loading earlier entries…" : "Load earlier entries"}</span>
										</button>
									</div>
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
									emptyMessage={
										runState === "hibernated"
											? "This conversation is hibernated. Send a message below to wake it."
											: "Send a message below to begin."
									}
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

								{notices.map((n) => (
									<Callout key={n.id} tone={n.tone === "error" ? "red" : undefined} title={n.title}>
										{n.message}
									</Callout>
								))}
							</>
						)}
					</div>
				</div>
				{active && <JumpToBottomChip visible={isDetached} hasUnread={hasUnread} onClick={() => scrollToBottom()} />}
			</div>

			<div className="shrink-0 px-5 pt-2 pb-4">
				{error && (
					<div className="mx-auto mb-1.5 w-full max-w-[760px] px-1">
						<p role="alert" className="text-[12px] text-red" data-conversation-error="">
							{error}
						</p>
					</div>
				)}
				<div
					ref={composerBoxRef}
					className="surface-composer mx-auto w-full max-w-[760px] rounded-[12px] border border-line-strong bg-raised shadow-[var(--shadow-composer,var(--shadow-hud))] transition-colors duration-[120ms] focus-within:border-ink/25"
					data-conversation-composer=""
				>
					<Popover open={slashOpen} modal={false}>
						<PopoverContent
							anchor={composerBoxRef}
							side="top"
							align="start"
							sideOffset={6}
							initialFocus={false}
							finalFocus={false}
							className="w-[min(460px,calc(100vw-24px))] p-1"
							data-conversation-autocomplete="slash"
						>
							<div id={slashListId} role="listbox" aria-label="Slash commands" className="max-h-60 overflow-y-auto">
								{slashSuggestions.map((cmd, index) => {
									const isHighlighted = index === activeSlashIndex;
									const cleanName = sanitize(cmd.name);
									return (
										<div
											key={cmd.name}
											id={`${slashListId}-${index}`}
											role="option"
											tabIndex={-1}
											aria-selected={isHighlighted}
											data-autocomplete-option={`/${cmd.name}`}
											data-highlighted={isHighlighted ? "" : undefined}
											onMouseDown={(event) => event.preventDefault()}
											onMouseEnter={() => setAutocompleteIndex(index)}
											onClick={() => applySlashAutocomplete(index)}
											className={cx(
												"flex min-h-[28px] cursor-default items-center gap-2 rounded-[4px] px-2 py-1 text-[12px] text-ink select-none",
												isHighlighted && "bg-menu-hi",
											)}
										>
											<span className="shrink-0 font-mono text-[12px] font-medium text-ink">/{cleanName}</span>
											{cmd.description && (
												<span className="min-w-0 flex-1 truncate text-[12px] text-muted">{sanitize(cmd.description)}</span>
											)}
											{cmd.source && <span className="ml-auto shrink-0 text-[11px] text-subtle">{cmd.source}</span>}
										</div>
									);
								})}
							</div>
						</PopoverContent>
					</Popover>

					{active && (
						<ContextTelemetryTrigger
							streamTarget={hudStreamTarget}
							telemetry={fallbackTelemetry}
							contextUsage={fallbackContextUsage}
							onCompact={!isSpeculativeActive ? () => void runActiveCmd({ type: "compact" }) : undefined}
							compacting={compacting}
							activeCatalogModel={activeCatalogModel}
							serviceTier={effectiveServiceTier}
							chartEffort={chartEffort}
							running={running}
							disabled={composerDisabled || !activeConnected}
							activePopover={hudPopover}
							onActivePopoverChange={(next) => {
								setHudPopover(next);
								if (next !== null) setModelPickerOpen(false);
							}}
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
							const nextValue = event.target.value;
							const nextCaret = event.target.selectionStart ?? nextValue.length;
							setMessage(nextValue);
							setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
							setAutocompleteIndex((cur) => (cur === 0 ? cur : 0));
							setDismissedTriggerKey((cur) => (cur === null ? cur : null));
						}}
						onClick={(event) => {
							const nextCaret = event.currentTarget.selectionStart ?? event.currentTarget.value.length;
							setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
						}}
						onKeyUp={(event) => {
							if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Escape") {
								const nextCaret = event.currentTarget.selectionStart ?? event.currentTarget.value.length;
								setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
							}
						}}
						onSelect={(event) => {
							const nextCaret = event.currentTarget.selectionStart ?? event.currentTarget.value.length;
							setCaret((cur) => (cur === nextCaret ? cur : nextCaret));
						}}
						onCompositionStart={() => {
							composingRef.current = true;
						}}
						onCompositionEnd={() => {
							composingRef.current = false;
						}}
						onKeyDown={handleKeyDown}
						placeholder={
							!active && capableNodes.length === 0
								? "Connect an updated pika-node to start a conversation…"
								: running
									? "Send a steering message…"
									: "Ask anything, or / for commands…"
						}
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
								disabled={active ? !activeConnected : capableNodes.length === 0}
								open={modelPickerOpen}
								onOpenChange={(next) => {
									setModelPickerOpen(next);
									if (next) setHudPopover(null);
								}}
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
							<ThinkingEffortPicker
								value={currentThinking}
								onChange={handleSelectThinking}
								reasoningSupported={currentModelMeta?.reasoning}
								disabled={active ? !activeConnected : capableNodes.length === 0}
							/>
						</div>

						<div className="flex flex-wrap items-center gap-1" role="group" aria-label="Conversation tools" data-conversation-tools="">
							{CONVERSATION_TOOL_ITEMS.map((item) => {
								const enabled = Boolean(currentTools[item.key]);
								const syncing = Boolean(
									activeAgentId &&
										effectiveMutationMeta.pendingLanes.has(`agent:${activeAgentId}:conversationTools:${item.key}`),
								);
								return (
									<ConversationToolPill
										key={item.key}
										toolKey={item.key}
										label={item.label}
										description={item.description}
										enabled={enabled}
										syncing={syncing}
										disabled={active ? !activeConnected : capableNodes.length === 0}
										onClick={() => handleToggleTool(item.key)}
									/>
								);
							})}

							{running ? (
								<button
									type="button"
									disabled={aborting}
									aria-busy={aborting || undefined}
									onClick={() => {
										if (!aborting) void runActiveCmd({ type: "abort" });
									}}
									aria-label={aborting ? "Stopping response" : "Stop response"}
									data-conversation-abort=""
									data-conversation-aborting={aborting ? "true" : undefined}
									className="ml-1 inline-flex size-[28px] items-center justify-center rounded-full bg-ink text-page transition-opacity hover:opacity-85 disabled:opacity-45"
								>
									<StopSquareGlyph />
								</button>
							) : (
								<button
									type="button"
									disabled={!canSend}
									onClick={() => void handleSubmit()}
									aria-label="Send message"
									data-conversation-send=""
									className="ml-1 inline-flex size-[28px] items-center justify-center rounded-full bg-ink text-page transition-opacity hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-30"
								>
									<SendArrowGlyph />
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
