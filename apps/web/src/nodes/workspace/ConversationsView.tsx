import { AlertTriangle, AppWindow, Bookmark, Cloud, Download, Ellipsis, Globe, Pin, Plug, Plus, RefreshCw, Search, SquarePen } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type MutableRefObject } from "react";
import { CloudDeleteConfirmDialog } from "../../cloud/CloudDeleteConfirmDialog";
import { CloudStatusDot } from "../../cloud/CloudStatusDot";
import { type CloudDeleteOptions, cloudConversationTitle } from "../../cloud/useCloudConversations";
import { UI_ICON_STROKE } from "../../components/icons";
import { KubaiConversationHero } from "../../components/KubaiIcons";
import { cx } from "../../components/ui";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../components/ui-shadcn/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui-shadcn/select";
import { copyText } from "../../lib/clipboard";
import type { CloudConversationSummary, CloudLocalBackupVerificationResult, CloudVerifiedExportReceipt } from "../../lib/cloud";
import { BAR_BUTTON } from "../chrome/Chrome";
import { isMenuKey, menuAtPointer, menuBelow, useMenu, type MenuAnchor, type MenuEntry } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import { agentLabel, isConversationAgent, isSpawningPhase, type AgentThreadState, type NodeView } from "../client";
import {
	DEFAULT_CONVERSATION_TOOLS, type AgentCommand, type AgentContextCategory, type AgentContextDetailsResult, type AgentInfo, type AgentSignal, type AgentSlashCommand,
	type AgentThinkingLevel, type AgentUIResponse, type ClientRole, type ConversationTools, type ServiceTier,
} from "../contract";
import { actionShortcut, type PageCommands } from "../keys";
import { EMPTY_AGENT_MUTATION_META, type AgentMutationMeta } from "../optimistic-ledger";
import type { AgentStreamSource } from "./AgentStreamContext";
import { AgentThreadView, UserPromptBubble, type AgentThreadDraftControls } from "./AgentThreadView";
import type { ComposerSubmitPayload } from "./ComposerDock";
import { shortAgo } from "./inbox";
import { isThinkingLevel, loadModelPreferences, type HarnessModelProvider } from "./modelPreferences";
import { SidebarSearch } from "./SidebarSearch";
import { HOVER_ACTIONS_CLASS, SidebarHeader, useDebouncedAgentPrefetch, useSidebarSearch } from "./sidebarShared";
import { agentMark, StatusGlyph, WorkingRing } from "./status";
import { errorMessage, isAgentRunningState, useDraftLanguage } from "./threadCanvasHooks";
import { useDelayedPending } from "./useDelayedPending";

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

const NODE_BADGE_CLASS = "shrink-0 rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-0.5 text-[11px] text-subtle";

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
	/** Additive RFC-010 Cloud Conversations sidebar props. */
	cloudEnabled?: boolean;
	cloudDrainMode?: boolean;
	cloudAcceptNew?: boolean;
	cloudConversations?: readonly CloudConversationSummary[];
	cloudLoadingList?: boolean;
	cloudListError?: unknown;
	onRetryCloudList?: () => void;
	cloudShowArchived?: boolean;
	onToggleCloudArchived?: (archived: boolean) => void;
	cloudHasMore?: boolean;
	cloudLoadingMore?: boolean;
	onLoadMoreCloud?: () => void;
	hasVerifiedCloudExport?: (conv: CloudConversationSummary) => boolean;
	cloudVerifiedExports?: Readonly<Record<string, CloudVerifiedExportReceipt>>;
	onVerifyCloudBackupFile?: (
		conv: CloudConversationSummary,
		file: File,
	) => Promise<CloudLocalBackupVerificationResult>;
	selectedCloudId?: string;
	isCloudDraft?: boolean;
	onSelectCloud?: (id: string) => void;
	onNewCloudConversation?: () => void;
	onToggleCloudPin?: (conv: CloudConversationSummary) => void;
	onArchiveCloud?: (conv: CloudConversationSummary) => void;
	onUnarchiveCloud?: (conv: CloudConversationSummary) => void;
	onDeleteCloud?: (conv: CloudConversationSummary, options?: CloudDeleteOptions) => void;
	onRepairCloudArchive?: (conv: CloudConversationSummary) => void;
	onExportCloud?: (conv: CloudConversationSummary) => void;
}

export function ConversationsSidebar({
	nodes, selectedKey, isDraft = false, darwinDesktop = false, onSelect, onNewConversation,
	onPrefetchAgent, onTogglePin, onArchive, onDelete, onCollapse, commands,
	cloudEnabled = false, cloudDrainMode = false, cloudAcceptNew = true, cloudConversations = [],
	cloudLoadingList = false, cloudListError = null, onRetryCloudList,
	cloudShowArchived = false, onToggleCloudArchived, cloudHasMore = false, cloudLoadingMore = false, onLoadMoreCloud,
	hasVerifiedCloudExport, cloudVerifiedExports, onVerifyCloudBackupFile, selectedCloudId, isCloudDraft = false,
	onSelectCloud, onNewCloudConversation, onToggleCloudPin, onArchiveCloud, onUnarchiveCloud, onDeleteCloud, onRepairCloudArchive, onExportCloud,
}: ConversationsSidebarProps) {
	const { query, setQuery, open: searchOpen, setOpen: setSearchOpen, inputRef: searchField } = useSidebarSearch(commands);
	const listRef = useRef<HTMLDivElement>(null);
	const rowMenu = useMenu();
	const [pendingDeleteCloud, setPendingDeleteCloud] = useState<CloudConversationSummary | null>(null);
	const { schedule: schedulePrefetch, cancel: cancelPrefetch } = useDebouncedAgentPrefetch(onPrefetchAgent);
	const now = Date.now();
	const conversations = useMemo(() => listConversations(nodes), [nodes]);
	const connectedNodes = useMemo(() => nodes.filter((n) => n.link.kind === "ready"), [nodes]);
	const canSpawn = connectedNodes.length > 0;
	const canCreateCloud = cloudEnabled && !cloudDrainMode && cloudAcceptNew && Boolean(onNewCloudConversation);
	const canCreateAny = canSpawn || canCreateCloud;
	const multiNode = nodes.length > 1;

	const needle = query.trim().toLowerCase();
	const filtered = useMemo(
		() => (needle ? conversations.filter((item) => agentLabel(item.agent).toLowerCase().includes(needle) || item.node.info.name.toLowerCase().includes(needle)) : conversations),
		[conversations, needle],
	);
	const filteredCloud = useMemo(
		() =>
			cloudEnabled
				? needle
					? cloudConversations.filter(
							(conv) =>
								cloudConversationTitle(conv).toLowerCase().includes(needle) ||
								"cloud".includes(needle) ||
								conv.id.toLowerCase().includes(needle),
						)
					: cloudConversations
				: [],
		[cloudConversations, cloudEnabled, needle],
	);
	const pinned = useMemo(() => filtered.filter((item) => item.agent.pinned), [filtered]);
	const recents = useMemo(() => filtered.filter((item) => !item.agent.pinned), [filtered]);

	const handlePrimaryNew = () => {
		if ((!canSpawn || selectedCloudId || isCloudDraft) && canCreateCloud && onNewCloudConversation) {
			onNewCloudConversation();
			return;
		}
		if (canSpawn) onNewConversation();
		else if (canCreateCloud && onNewCloudConversation) onNewCloudConversation();
	};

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
		const isSpawning = isSpawningPhase(item.node.agentThreads?.get(item.agent.agentId)?.spawnPhase);
		const title = agentLabel(item.agent);
		const ts = item.agent.updatedAt ?? item.agent.createdAt;
		const prefetch = () => schedulePrefetch(item.node.info.id, item.agent.agentId, item.node.link.kind === "ready");
		return (
			<li
				key={item.key}
				className="group relative"
				data-conversation-item={item.agent.agentId}
				onContextMenu={(event) => {
					if (isSpawning) return;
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
						if (isSpawning || !isMenuKey(event)) return;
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
				{!isSpawning && (onTogglePin || onArchive || onDelete) && (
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

	const renderCloudRow = (conv: CloudConversationSummary) => {
		const active = !isCloudDraft && conv.id === selectedCloudId;
		const title = cloudConversationTitle(conv);
		const isSealed = conv.lifecycleState === "sealed";
		const isDesynced = conv.archiveState === "desynced" && !isSealed;
		const ts = conv.updatedAt ?? conv.createdAt;
		return (
			<li key={conv.id} className="group relative" data-cloud-conversation-item={conv.id}>
				<button
					type="button"
					aria-current={active ? "true" : undefined}
					data-active={active ? "true" : undefined}
					data-conversation-row={conv.id}
					data-cloud-conversation-row={conv.id}
					onClick={() => onSelectCloud?.(conv.id)}
					className="flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 pr-8 text-left ws-nav-row"
				>
					<CloudStatusDot status={conv.status} lifecycleState={conv.lifecycleState} size={11} />
					<span className={cx("min-w-0 flex-1 truncate text-[13px]", active ? "font-medium text-ink" : "text-muted group-hover:text-ink")}>
						{title}
					</span>
					{isDesynced && (
						<span
							data-cloud-row-desync={conv.id}
							{...tip("Archive mirror desynced — click menu to repair")}
							className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-yellow-soft px-1 py-px text-[11px] font-medium text-yellow group-focus-within:hidden group-hover:hidden"
						>
							<AlertTriangle size={10} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
							<span>Desynced</span>
						</span>
					)}
					{isSealed && (
						<span
							data-cloud-row-sealed={conv.id}
							className="shrink-0 rounded-[4px] bg-[var(--ws-subtle,var(--color-soft))] px-1.5 py-px text-[11px] text-subtle group-focus-within:hidden group-hover:hidden"
						>
							Sealed
						</span>
					)}
					{conv.pinned && !isDesynced && !isSealed && (
						<Pin size={10} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth fill="currentColor" aria-hidden="true" className="shrink-0 text-subtle group-focus-within:hidden group-hover:hidden" />
					)}
					{ts !== undefined && (
						<span className="shrink-0 text-[11px] text-subtle tnum group-focus-within:hidden group-hover:hidden">{shortAgo(ts, now)}</span>
					)}
				</button>
				{(onToggleCloudPin || onRepairCloudArchive || onExportCloud || onArchiveCloud || onDeleteCloud) && (
					<div className={cx("absolute inset-y-0 right-1.5", HOVER_ACTIONS_CLASS)}>
						<DropdownMenu modal={false}>
							<DropdownMenuTrigger
								type="button"
								aria-label={`Actions for ${title}`}
								data-cloud-row-menu={conv.id}
								className="flex size-[22px] items-center justify-center rounded-[4px] ws-ghost"
							>
								<Ellipsis size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
							</DropdownMenuTrigger>
							<DropdownMenuContent side="bottom" align="end" sideOffset={4} className="min-w-[164px]">
								{onToggleCloudPin && (
									<DropdownMenuItem onClick={() => onToggleCloudPin(conv)}>{conv.pinned ? "Unpin" : "Pin"}</DropdownMenuItem>
								)}
								{isDesynced && onRepairCloudArchive && (
									<DropdownMenuItem onClick={() => onRepairCloudArchive(conv)} data-cloud-row-repair={conv.id}>
										<RefreshCw size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="mr-1.5 inline" />
										Repair archive
									</DropdownMenuItem>
								)}
								{onExportCloud && (
									<DropdownMenuItem onClick={() => onExportCloud(conv)} data-cloud-row-export={conv.id}>
										<Download size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" className="mr-1.5 inline" />
										Export NDJSON
									</DropdownMenuItem>
								)}
								{!isSealed && !cloudDrainMode && !conv.archived && onArchiveCloud && (
									<DropdownMenuItem onClick={() => onArchiveCloud(conv)}>Archive</DropdownMenuItem>
								)}
								{!isSealed && !cloudDrainMode && conv.archived && onUnarchiveCloud && (
									<DropdownMenuItem onClick={() => onUnarchiveCloud(conv)}>Unarchive</DropdownMenuItem>
								)}
								{onDeleteCloud && (
									<>
										<DropdownMenuSeparator />
										<DropdownMenuItem
											variant="destructive"
											disabled={(isSealed || cloudDrainMode) && !(isSealed && hasVerifiedCloudExport?.(conv))}
											onClick={() => setPendingDeleteCloud(conv)}
											data-cloud-row-delete={conv.id}
										>
											Delete…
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

	const sections = [
		{ id: "pinned", label: "Pinned", ariaLabel: "Pinned conversations", items: pinned, icon: <Pin size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth fill="currentColor" aria-hidden="true" /> },
		{ id: "recents", label: "Recents", ariaLabel: "Recent conversations", items: recents, icon: null },
	] as const;

	const totalShown = filtered.length + filteredCloud.length;
	const livePendingDeleteCloud = pendingDeleteCloud
		? (cloudConversations.find((c) => c.id === pendingDeleteCloud.id) ?? pendingDeleteCloud)
		: null;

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
					disabled={!canCreateAny}
					onClick={handlePrimaryNew}
					data-new-conversation=""
					className="group flex h-[28px] w-full items-center gap-2 rounded-[4px] px-2 text-left text-[13px] font-medium text-ink transition-colors duration-[120ms] ws-nav-row disabled:cursor-not-allowed disabled:opacity-45"
				>
					<SquarePen size={14} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth className="shrink-0 text-muted transition-colors duration-[140ms] group-hover:text-ink" aria-hidden="true" />
					<span className="min-w-0 flex-1 truncate">New Conversation</span>
				</button>

				{!cloudEnabled && connectedNodes.length === 0 && (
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
					if (!canCreateAny) return;
					event.preventDefault();
					rowMenu.open({
						...menuAtPointer(event),
						items: [{ id: "new-conversation", label: "New Conversation", icon: "sparkle", run: handlePrimaryNew }],
						label: "Conversations",
						attrs: { "data-conversations-bg-menu": "" },
					});
				}}
			>
				{cloudEnabled && (
					<section aria-label="Cloud conversations" data-conversations-section="cloud" className="overflow-hidden border border-[var(--ws-line,var(--color-line))] ws-card">
						<div className="flex h-7 items-center gap-1.5 px-2 text-[11px] font-medium text-subtle">
							<Cloud size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
							<span className="flex-1">Cloud</span>
							{cloudDrainMode && <span className="text-[11px] text-yellow">Drain</span>}
							{onToggleCloudArchived && (
								<button
									type="button"
									aria-pressed={cloudShowArchived}
									onClick={() => onToggleCloudArchived(!cloudShowArchived)}
									data-cloud-archived-toggle=""
									{...tip(cloudShowArchived ? "Show active cloud conversations" : "Show archived cloud conversations")}
									className={cx(
										"inline-flex h-5 items-center rounded-[4px] px-1.5 text-[11px] transition-colors",
										cloudShowArchived
											? "bg-[var(--ws-active,var(--color-soft))] font-medium text-ink"
											: "text-subtle hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink",
									)}
								>
									Archived
								</button>
							)}
							<span className="tnum">{filteredCloud.length}</span>
							{canCreateCloud && onNewCloudConversation && (
								<button
									type="button"
									onClick={onNewCloudConversation}
									aria-label="New cloud conversation"
									data-new-cloud-conversation=""
									{...tip("New cloud conversation")}
									className="inline-flex size-5 items-center justify-center rounded-[4px] text-subtle transition-colors hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink"
								>
									<Plus size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
								</button>
							)}
						</div>
						{filteredCloud.length > 0 ? (
							<>
								<ul className="space-y-0.5 p-1">{filteredCloud.map(renderCloudRow)}</ul>
								{cloudHasMore && onLoadMoreCloud && (
									<div className="px-1 pb-1">
										<button
											type="button"
											disabled={cloudLoadingMore}
											onClick={onLoadMoreCloud}
											data-cloud-load-more=""
											className="flex h-[26px] w-full items-center justify-center rounded-[4px] text-[12px] text-subtle transition-colors hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink disabled:opacity-45"
										>
											{cloudLoadingMore ? "Loading more…" : "Load more"}
										</button>
									</div>
								)}
							</>
						) : cloudListError ? (
							<div className="space-y-1.5 px-2 pb-2" role="alert" data-cloud-conversations-error="">
								<p className="text-[12px] text-red">
									{cloudListError instanceof Error && cloudListError.message
										? `Failed to load cloud conversations: ${cloudListError.message}`
										: "Failed to load cloud conversations."}
								</p>
								{onRetryCloudList && (
									<button
										type="button"
										onClick={onRetryCloudList}
										data-cloud-conversations-retry=""
										className="inline-flex h-[24px] items-center gap-1 rounded-[4px] border border-[var(--ws-line,var(--color-line))] px-2 text-[12px] font-medium text-ink transition-colors hover:bg-[var(--ws-hover,var(--color-hover))]"
									>
										<RefreshCw size={11} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
										<span>Retry</span>
									</button>
								)}
							</div>
						) : cloudLoadingList ? (
							<div
								className="flex items-center gap-1.5 px-2 pb-2 text-[12px] text-subtle"
								role="status"
								data-cloud-conversations-loading=""
							>
								<WorkingRing size={11} />
								<span>Loading cloud conversations…</span>
							</div>
						) : (
							<p className="px-2 pb-2 text-[12px] text-subtle" data-cloud-conversations-empty="">
								{needle
									? "No cloud matches"
									: cloudShowArchived
										? "No archived cloud conversations"
										: cloudDrainMode
											? "Drain mode — read-only"
											: "No cloud conversations yet"}
							</p>
						)}
					</section>
				)}

				{totalShown === 0 && !cloudEnabled && (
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
			{livePendingDeleteCloud && onDeleteCloud && (
				<CloudDeleteConfirmDialog
					conversation={livePendingDeleteCloud}
					drainMode={cloudDrainMode}
					verifiedReceipt={cloudVerifiedExports?.[livePendingDeleteCloud.id]}
					hasVerifiedExport={Boolean(
						livePendingDeleteCloud.lifecycleState === "sealed" &&
							hasVerifiedCloudExport?.(livePendingDeleteCloud),
					)}
					{...(onVerifyCloudBackupFile ? { onVerifyLocalFile: onVerifyCloudBackupFile } : {})}
					onConfirm={(opts) => {
						const target = livePendingDeleteCloud;
						setPendingDeleteCloud(null);
						onDeleteCloud(target, opts);
					}}
					onCancel={() => setPendingDeleteCloud(null)}
				/>
			)}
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
		input: { message: string; provider?: string; model?: string; thinking?: AgentThinkingLevel; serviceTier?: ServiceTier; language?: string; conversationTools: ConversationTools },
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
	onReadContextDetails?: (nodeId: string, agentId: string, category: AgentContextCategory) => Promise<AgentContextDetailsResult>;
	onCommand: (nodeId: string, agentId: string, command: AgentCommand) => Promise<void>;
	onPrewarm?: (nodeId: string, agentId: string) => void;
	onRespond: (nodeId: string, agentId: string, requestId: string, response: AgentUIResponse) => Promise<void>;
	onStop: (nodeId: string, agentId: string, signal?: AgentSignal) => Promise<void>;
	onTogglePin?: (nodeId: string, agent: AgentInfo) => void;
	onArchive?: (nodeId: string, agent: AgentInfo) => void;
	onDelete?: (nodeId: string, agent: AgentInfo) => void;
	onQuickOpen?: () => void;
	streamSource?: AgentStreamSource | null;
	storeOwnedOptimistic?: boolean;
	canSwitchToCloudDraft?: boolean;
	onSwitchToCloudDraft?: () => void;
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
	onLoadMore, onReadEntry, onReadContextDetails, onCommand, onPrewarm, onRespond, onStop, onTogglePin, onArchive, onDelete,
	onQuickOpen, streamSource, storeOwnedOptimistic = false, canSwitchToCloudDraft = false, onSwitchToCloudDraft,
}: ConversationCanvasProps) {
	const nodeSelectId = useId();
	const connectedNodes = useMemo(() => nodes.filter((n) => n.link.kind === "ready"), [nodes]);
	const connectedNodeItems = useMemo(() => connectedNodes.map((n) => ({ value: n.info.id, label: n.info.name })), [connectedNodes]);

	const [draftNodeId, setDraftNodeId] = useState<string>(() => connectedNodes[0]?.info.id ?? "");
	const [draftTools, setDraftTools] = useState<ConversationTools>(() => ({ ...DEFAULT_CONVERSATION_TOOLS }));
	const [draftLanguage, setDraftLanguage] = useDraftLanguage();
	const [draftModel, setDraftModel] = useState<DraftModelConfig>(() => {
		const prefs = loadModelPreferences();
		return {
			provider: prefs.lastModel?.provider,
			modelId: prefs.lastModel?.modelId,
			thinking: isThinkingLevel(prefs.lastThinking) ? prefs.lastThinking : "medium",
			serviceTier: prefs.lastServiceTier,
		};
	});
	const [draftPending, setDraftPending] = useState<{ id: string; text: string } | null>(null);
	const [actionError, setActionError] = useState<string>();

	const configSeqRef = useRef(0);
	const prevActiveIdRef = useRef<string | undefined>(active?.agent.agentId);
	const draftPendingRef = useRef<{ id: string; text: string } | null>(null);
	const draftSpawnSeqRef = useRef(0);
	const awaitingPendingBindSeqRef = useRef<number | null>(null);
	const activePendingForSeqRef = useRef<{ seq: number; pendingId: string } | null>(null);
	const isSpawningActiveRef = useRef(false);

	useEffect(() => {
		if (connectedNodes.length === 0) setDraftNodeId("");
		else if (!connectedNodes.some((n) => n.info.id === draftNodeId)) setDraftNodeId(connectedNodes[0]!.info.id);
	}, [connectedNodes, draftNodeId]);

	const activeNodeId = active?.node.info.id;
	const activeAgentId = active?.agent.agentId;
	const isSpawningActive = isSpawningPhase(thread?.spawnPhase);
	isSpawningActiveRef.current = isSpawningActive;
	const activeConnected = active ? active.node.link.kind === "ready" : connectedNodes.length > 0;
	const effectiveNodeId = active
		? active.node.info.id
		: connectedNodes.some((n) => n.info.id === draftNodeId)
			? draftNodeId
			: (connectedNodes[0]?.info.id ?? "");
	const effectiveNode = useMemo(() => (effectiveNodeId ? nodes.find((n) => n.info.id === effectiveNodeId) : undefined), [effectiveNodeId, nodes]);
	const resolvedProviders = useMemo(
		() => (effectiveNodeId && providersByNode ? (providersByNode.get(effectiveNodeId) ?? []) : providers),
		[effectiveNodeId, providersByNode, providers],
	);
	const resolvedClientRole = effectiveNodeId && clientRoleOf ? clientRoleOf(effectiveNodeId) : clientRole;
	const handleConnectProvider = useMemo(
		() => (onConnectProvider ? (providerId?: string) => onConnectProvider(providerId, effectiveNodeId || undefined) : undefined),
		[onConnectProvider, effectiveNodeId],
	);

	useEffect(() => {
		const prevId = prevActiveIdRef.current;
		prevActiveIdRef.current = activeAgentId;
		const wasTrackedPending = prevId !== undefined && activePendingForSeqRef.current?.pendingId === prevId;
		if (!wasTrackedPending) setActionError(undefined);
		if (activeAgentId) {
			if (prevId === undefined && awaitingPendingBindSeqRef.current === draftSpawnSeqRef.current && isSpawningActiveRef.current) {
				activePendingForSeqRef.current = { seq: draftSpawnSeqRef.current, pendingId: activeAgentId };
				awaitingPendingBindSeqRef.current = null;
			} else if (activePendingForSeqRef.current?.pendingId !== activeAgentId) {
				activePendingForSeqRef.current = null;
				awaitingPendingBindSeqRef.current = null;
			}
		} else if (!wasTrackedPending) {
			activePendingForSeqRef.current = null;
		}
	}, [activeNodeId, activeAgentId]);

	const consumeDraftPending = useCallback(() => {
		draftPendingRef.current = null;
		setDraftPending(null);
	}, []);

	const effectiveMutationMeta = mutationMeta ?? (activeAgentId ? active?.node.agentMutationMeta?.get(activeAgentId) : undefined) ?? EMPTY_AGENT_MUTATION_META;
	const resolvedSlashCommands = useMemo(() => {
		if (availableCommands && availableCommands.length > 0) return availableCommands;
		if (resolveCommands && effectiveNodeId) return resolveCommands(effectiveNodeId, activeAgentId);
		return undefined;
	}, [activeAgentId, availableCommands, effectiveNodeId, resolveCommands]);

	const runState = thread?.runState ?? active?.agent.runState ?? "idle";
	const running = active !== undefined && isAgentRunningState(runState);
	const compacting = Boolean(thread?.compacting || effectiveMutationMeta.compactingSince);
	const currentTools: ConversationTools = active ? (active.agent.conversationTools ?? DEFAULT_CONVERSATION_TOOLS) : draftTools;
	const showDraftPendingStatus = useDelayedPending(Boolean(!active && draftPending), { showDelayMs: 200, minHoldMs: 300 });
	const controlsDisabled = !activeConnected;
	const composerDisabled = !active && connectedNodes.length === 0;
	const title = active ? agentLabel(active.agent) : draftPending ? draftPending.text.slice(0, 72) : "New Conversation";

	const handleToggleTool = (key: keyof ConversationTools) => {
		setActionError(undefined);
		if (!active) { setDraftTools((prev) => ({ ...prev, [key]: !prev[key] })); return; }
		if (!activeConnected) return;
		const promise = onToggleTool
			? onToggleTool(active.node.info.id, active.agent.agentId, key)
			: onUpdateTools(active.node.info.id, active.agent.agentId, { ...currentTools, [key]: !currentTools[key] });
		void promise.catch((failure) => setActionError(errorMessage(failure)));
	};

	const handleDraftSelectModel = (nextProvider: string, nextModelId: string, nextServiceTier?: ServiceTier, nextThinking?: AgentThinkingLevel) => {
		setDraftModel((prev) => ({
			...prev,
			provider: nextProvider,
			modelId: nextModelId,
			...(nextServiceTier ? { serviceTier: nextServiceTier } : {}),
			...(nextThinking ? { thinking: nextThinking } : {}),
		}));
	};

	const handleDraftThinkingChange = (level: AgentThinkingLevel) => {
		setDraftModel((prev) => ({ ...prev, thinking: level }));
	};

	const handleDraftServiceTierChange = (tier: ServiceTier) => {
		setDraftModel((prev) => ({ ...prev, serviceTier: tier }));
	};

	const handleDraftSubmit = (payload: ComposerSubmitPayload, controls: AgentThreadDraftControls) => {
		const trimmed = payload.message.trim();
		if (!trimmed || draftPendingRef.current || !effectiveNodeId) return;
		const draftOptId = `cdraft-${Date.now()}-${++configSeqRef.current}`;
		const spawnSeq = ++draftSpawnSeqRef.current;
		awaitingPendingBindSeqRef.current = spawnSeq;
		activePendingForSeqRef.current = null;
		setActionError(undefined);
		const nextPending = { id: draftOptId, text: trimmed };
		draftPendingRef.current = nextPending;
		setDraftPending(nextPending);
		void onSpawnConversation(effectiveNodeId, {
			message: trimmed,
			...(draftModel.provider ? { provider: draftModel.provider } : {}),
			...(draftModel.modelId ? { model: draftModel.modelId } : {}),
			...(draftModel.thinking ? { thinking: draftModel.thinking } : {}),
			...(draftModel.serviceTier ? { serviceTier: draftModel.serviceTier } : {}),
			...(draftLanguage ? { language: draftLanguage } : {}),
			conversationTools: draftTools,
		}).catch((failure) => {
			if (awaitingPendingBindSeqRef.current === spawnSeq) awaitingPendingBindSeqRef.current = null;
			if (draftPendingRef.current?.id === draftOptId) {
				draftPendingRef.current = null;
				setDraftPending(null);
			}
			const currentActive = prevActiveIdRef.current;
			const bound = activePendingForSeqRef.current;
			const stillOwnsView =
				draftSpawnSeqRef.current === spawnSeq &&
				(currentActive === undefined || (bound !== null && bound.seq === spawnSeq && currentActive === bound.pendingId));
			if (stillOwnsView) {
				controls.restoreDraft(trimmed);
				controls.setError(errorMessage(failure));
				queueMicrotask(controls.focusInput);
			}
		});
	};

	const boundAttach = useCallback((agentId: string) => { if (activeNodeId) onAttach(activeNodeId, agentId); }, [activeNodeId, onAttach]);
	const boundDetach = useCallback((agentId: string) => { if (activeNodeId) onDetach(activeNodeId, agentId); }, [activeNodeId, onDetach]);
	const boundLoadMore = useMemo(
		() => (activeNodeId && onLoadMore ? (agentId: string, beforeEntryId: string) => onLoadMore(activeNodeId, agentId, beforeEntryId) : undefined),
		[activeNodeId, onLoadMore],
	);
	const boundReadEntry = useMemo(
		() => (activeNodeId && onReadEntry ? (agentId: string, entryId: string) => onReadEntry(activeNodeId, agentId, entryId) : undefined),
		[activeNodeId, onReadEntry],
	);
	const boundReadContextDetails = useMemo(
		() =>
			activeNodeId && onReadContextDetails
				? (agentId: string, category: AgentContextCategory) => onReadContextDetails(activeNodeId, agentId, category)
				: undefined,
		[activeNodeId, onReadContextDetails],
	);
	const boundCommand = useCallback(
		(agentId: string, command: AgentCommand) => (activeNodeId ? onCommand(activeNodeId, agentId, command) : Promise.resolve()),
		[activeNodeId, onCommand],
	);
	const boundPrewarm = useMemo(
		() => (activeNodeId && onPrewarm ? (agentId: string) => onPrewarm(activeNodeId, agentId) : undefined),
		[activeNodeId, onPrewarm],
	);
	const boundRespond = useCallback(
		(agentId: string, requestId: string, response: AgentUIResponse) => (activeNodeId ? onRespond(activeNodeId, agentId, requestId, response) : Promise.resolve()),
		[activeNodeId, onRespond],
	);
	const boundStop = useCallback(
		(agentId: string, signal?: AgentSignal) => (activeNodeId ? onStop(activeNodeId, agentId, signal) : Promise.resolve()),
		[activeNodeId, onStop],
	);
	const boundChangeServiceTier = useMemo(
		() =>
			activeNodeId && activeAgentId && onChangeServiceTier
				? (tier: ServiceTier) => onChangeServiceTier(activeNodeId, activeAgentId, tier)
				: undefined,
		[activeAgentId, activeNodeId, onChangeServiceTier],
	);

	const header = (
		<header className="flex h-10 shrink-0 items-center justify-between gap-2 px-5">
			<div className="flex min-w-0 items-center gap-2">
				{active && <StatusGlyph mark={agentMark({ ...active.agent, runState })} size={11} />}
				<h1 className="truncate text-[14px] font-semibold text-ink" data-conversation-title="">{title}</h1>
				{active && nodes.length > 1 && <span className={NODE_BADGE_CLASS}>{active.node.info.name}</span>}
			</div>

			<div className="flex shrink-0 items-center gap-1.5">
				{!active && canSwitchToCloudDraft && onSwitchToCloudDraft && (
					<div
						role="group"
						aria-label="Conversation runtime"
						data-conversation-runtime-switch=""
						className="inline-flex items-center rounded-[6px] border border-line bg-soft p-0.5 text-[12px]"
					>
						<button
							type="button"
							aria-pressed={false}
							onClick={onSwitchToCloudDraft}
							className="inline-flex h-[22px] items-center gap-1 rounded-[4px] px-2 text-muted transition-colors hover:text-ink"
						>
							<Cloud size={12} strokeWidth={UI_ICON_STROKE} absoluteStrokeWidth aria-hidden="true" />
							<span>Cloud</span>
						</button>
						<button
							type="button"
							aria-pressed={true}
							className="inline-flex h-[22px] items-center gap-1 rounded-[4px] bg-raised px-2 font-medium text-ink"
						>
							<span>Node</span>
						</button>
					</div>
				)}
				{!active && connectedNodes.length > 1 && (
					<div className="inline-flex items-center gap-1.5 text-[12px] text-subtle">
						<label htmlFor={nodeSelectId}>Node</label>
						<Select
							items={connectedNodeItems}
							value={effectiveNodeId}
							onValueChange={(next) => {
								if (next) setDraftNodeId(next);
							}}
						>
							<SelectTrigger
								id={nodeSelectId}
								size="sm"
								aria-label="Conversation node"
								data-conversation-node-select=""
								className="w-auto min-w-[104px] border-line bg-page px-2"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{connectedNodes.map((n) => (
									<SelectItem key={n.info.id} value={n.info.id}>
										{n.info.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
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

				{active && !isSpawningActive && (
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
						onCompact={() => {
							setActionError(undefined);
							void onCommand(active.node.info.id, active.agent.agentId, { type: "compact" }).catch((failure) => setActionError(errorMessage(failure)));
						}}
						onArchive={onArchive}
						onStop={() => {
							setActionError(undefined);
							void onStop(active.node.info.id, active.agent.agentId, "SIGTERM").catch((failure) => setActionError(errorMessage(failure)));
						}}
						onDelete={onDelete}
					/>
				)}
			</div>
		</header>
	);

	const draftContent = draftPending ? (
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
		</div>
	);

	const toolsBar = (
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
		</div>
	);

	return (
		<AgentThreadView
			surface="conversation"
			node={effectiveNodeId}
			nodeName={effectiveNode?.info.name ?? ""}
			home={effectiveNode?.link.kind === "ready" ? effectiveNode.link.welcome.home : "/"}
			{...(active ? { agent: active.agent } : {})}
			{...(thread ? { thread } : {})}
			connected={activeConnected}
			{...(resolvedClientRole ? { clientRole: resolvedClientRole } : {})}
			providers={resolvedProviders}
			{...(handleConnectProvider ? { onConnectProvider: handleConnectProvider } : {})}
			onAttach={boundAttach}
			onDetach={boundDetach}
			{...(boundLoadMore ? { onLoadMore: boundLoadMore } : {})}
			{...(boundReadEntry ? { onReadEntry: boundReadEntry } : {})}
			{...(boundReadContextDetails ? { onReadContextDetails: boundReadContextDetails } : {})}
			onCommand={boundCommand}
			{...(boundPrewarm ? { onPrewarm: boundPrewarm } : {})}
			onRespond={boundRespond}
			onStop={boundStop}
			{...(boundChangeServiceTier ? { onChangeServiceTier: boundChangeServiceTier } : {})}
			{...(resolvedSlashCommands ? { availableCommands: resolvedSlashCommands } : {})}
			{...(effectiveNode?.learnedCommands?.conversation ? { learnedCommands: effectiveNode.learnedCommands.conversation } : {})}
			mutationMeta={effectiveMutationMeta}
			{...(streamSource !== undefined ? { streamSource } : {})}
			storeOwnedOptimistic={storeOwnedOptimistic}
			header={header}
			draft={{
				content: draftContent,
				provider: draftModel.provider,
				modelId: draftModel.modelId,
				thinking: draftModel.thinking,
				...(draftModel.serviceTier ? { serviceTier: draftModel.serviceTier } : {}),
				...(draftLanguage ? { responseLanguage: draftLanguage } : {}),
				sending: Boolean(!active && draftPending),
				optimisticPrompt: draftPending,
				onConsumeOptimisticPrompt: consumeDraftPending,
				onSelectModel: handleDraftSelectModel,
				onThinkingChange: handleDraftThinkingChange,
				onChangeServiceTier: handleDraftServiceTierChange,
				onChangeResponseLanguage: setDraftLanguage,
				onSubmit: handleDraftSubmit,
			}}
			toolsBar={toolsBar}
			composerDisabled={composerDisabled || !activeConnected}
			composerPlaceholder={
				!active && connectedNodes.length === 0
					? "Connect a node to start a conversation…"
					: running
						? "Send a steering message…"
						: "Ask anything, or / for commands…"
			}
			{...(actionError ? { composerError: actionError } : {})}
			onDismissComposerError={() => setActionError(undefined)}
			composerClassName="max-w-[720px] xl:max-w-[820px] 2xl:max-w-[900px] min-[1920px]:max-w-[980px]"
			hideHeader
		/>
	);
}
