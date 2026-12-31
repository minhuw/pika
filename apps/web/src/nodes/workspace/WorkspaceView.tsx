/** One place's workspace: split tree of tab groups with live dividers, drag-to-reorder/split, and strip actions. */

import {
	DndContext,
	type DragEndEvent,
	type DragMoveEvent,
	DragOverlay,
	type DragStartEvent,
	PointerSensor,
	useDraggable,
	useSensor,
	useSensors,
} from "@dnd-kit/core";
import {
	type CSSProperties,
	type KeyboardEvent,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { FileTypeIcon } from "../../components/FileTypeIcon";
import { Icon, uiIcon } from "../../components/icons";
import { KubaiCodeEmptyHero, KubaiWorkspaceEmptyHero } from "../../components/KubaiIcons";
import { Button, cn, IconButton, Pressable } from "../../components/ui";
import type { DocumentMachines } from "../../documents/host";
import { ApiContext } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import type { Theme } from "../../lib/theme";
import type { LogicalProject, WorkspaceSummary } from "../../lib/types";
import type { CodeEditorSelection } from "../CodeEditor";
import type { NodeChannel } from "../channel";
import type { LocalDesktopNodeIdentity } from "../chrome/folderPickerWiring";
import { InlineRename } from "../chrome/InlineRename";
import { isMenuKey, type MenuEntry, type MenuGlyph, MenuIcon, useMenu } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import { type AgentThreadState, agentLabel, isSpawningPhase, type NodesClient, type NodeView, paneLabel } from "../client";
import {
	type AgentCommand,
	type AgentContextCategory,
	type AgentContextDetailsResult,
	type AgentInfo,
	type AgentSignal,
	type AgentStopTaskResult,
	type AgentUIResponse,
	type Checkout,
	type ClientRole,
	type StopTaskTarget,
	sanitize,
	type TerminalInfo,
} from "../contract";
import { type EditorSnapshot, type EditorStore, isDirty } from "../editor";
import { diffKind, EditorTabBody } from "../FilePanel";
import { baseName, type NodeFiles, within } from "../files";
import { type ActionId, actionShortcut } from "../keys";
import type { SendOutcome } from "../message-drafts";
import type { AgentMutationMeta } from "../optimistic-ledger";
import { BrowserTab } from "../panes/BrowserTab";
import { DesktopTab } from "../panes/DesktopTab";
import type { PaneDirection, PaneTree } from "../panes/pane-tree";
import { type TerminalCommand, type TerminalSlots, TerminalSlotsContext } from "../panes/slot-contract";
import { TerminalSplitView } from "../panes/TerminalSplitView";
import { resolveSlashCommands } from "../slash-commands";
import type { AgentBotAssignmentProps } from "./AgentBotMenu";
import { AgentStreamProvider, type AgentStreamSource } from "./AgentStreamContext";
import { AgentOverflowMenu } from "./AgentThreadView";
import type { HarnessSlashCommand } from "./ComposerDock";
import { type BotCatalogEntry, createBotNameLookup, deriveAgentActor, hasCloudCapability, resolveTurnRunState } from "./cloudCollaboration";
import type { CollaborationPeer } from "./collaboration";
import { ReviewCommentsCard } from "./DiffReviewControls";
import type { DraftNodeOption, DraftThreadSubmitParams, OpenSpawnDialogContext } from "./DraftThreadView";
import { type Box, type DropZone, dropZone, TAB_STRIP_HEIGHT, zonePreview } from "./drop-zone";
import {
	FloatingHighlightsCard,
	type FloatingHighlightsChangedFile,
	type FloatingHighlightsDiffStat,
	type FloatingHighlightsTerminalItem,
} from "./FloatingHighlightsCard";
import type { FileAgents } from "./fileAgents";
import { HudTelemetryContext } from "./hud/HudTelemetryContext";
import { type AgentChatroomSummary, isServiceTier, type ServiceTier } from "./hud/types";
import { LspStatusPill } from "./LspStatusPill";
import { clampRatio, type GroupTree, type Side, type TreePath } from "./layout-tree";
import type { MajorMode } from "./majorMode";
import {
	type AgentTab,
	activeTab,
	type DraftTab,
	type Group,
	groupOf,
	type TerminalTab,
	tabTerminals,
	type Workspace,
	type WorkspaceTab,
} from "./model";
import type { HarnessModelProvider } from "./modelPreferences";
import type { ReviewComment } from "./reviewComments";
import { scrollActiveTabIntoView } from "./StudioBars";
import { agentMark, paneMark, StatusGlyph, strongestMark } from "./status";
import type { CodeContextSelection, SurfaceContextChip } from "./surfaceContext";
import { ThreadTabShell } from "./ThreadTabShell";

function opt<T extends object>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
	return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export interface WorkspaceActions {
	activate(tabId: string): void;
	focusGroup(groupId: string): void;
	close(tabId: string): void;
	closeOthers(tabId: string): void;
	setPinned(tabId: string, pinned: boolean): void;
	move(tabId: string, groupId: string, index?: number): void;
	split(tabId: string, groupId: string, side: Side): void;
	setRatio(path: TreePath, ratio: number): void;
	setPanes(tabId: string, tree: PaneTree): void;
	focusPane(tabId: string, terminalId: string): void;
	splitPane(tabId: string, direction: PaneDirection): void;
	closePane(tabId: string, terminalId: string): void;
	newTerminal(groupId: string): void;
	promote(tabId: string): void;
	resizeEnd(): void;
	renamePane?(terminalId: string, label: string | null): void;
}

export interface AgentThreadActions {
	attach(agentId: string): void;
	detach(agentId: string): void;
	loadMore?(agentId: string, beforeEntryId: string): Promise<void>;
	readEntry?(agentId: string, entryId: string): Promise<string>;
	readContextDetails?(agentId: string, category: AgentContextCategory): Promise<AgentContextDetailsResult>;
	command(agentId: string, command: AgentCommand): Promise<void>;
	prewarm?(agentId: string): void;
	respond(agentId: string, requestId: string, response: AgentUIResponse): Promise<void>;
	stop(agentId: string, signal?: AgentSignal): Promise<void>;
	stopTask?(agentId: string, target: StopTaskTarget): Promise<AgentStopTaskResult>;
	archive?(agentId: string, archived: boolean): Promise<void>;
	dismissInterruption?(agentId: string): Promise<void>;
	deleteSession?(agent: AgentInfo): void;
	openBrowser?(agentId: string): void;
	openShell?(): void;
	onError?(error: unknown): void;
}

export interface WorkspaceViewProps {
	node: string;
	nodeName: string;
	nodeView?: NodeView;
	client?: NodesClient | null;
	home: string;
	ws: Workspace;
	channel?: NodeChannel;
	clientRole?: ClientRole;
	checkouts?: readonly Checkout[];
	activeWorktreePath?: string;
	availableNodes?: readonly DraftNodeOption[];
	onSelectDraftNode?: (nodeId: string, options?: { workspaceId?: string }) => void;
	workspaces?: readonly WorkspaceSummary[];
	logicalProjects?: readonly LogicalProject[];
	activeProjectId?: string | null;
	agentProjectByKey?: Readonly<Record<string, string | null>>;
	onOpenProjectManager?: () => void;
	bots?: readonly BotCatalogEntry[];
	onCreateWorkspace?: () => void;
	files?: NodeFiles;
	listFolders?: (dir: string) => Promise<string[]>;
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	modelProviders?: readonly HarnessModelProvider[];
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	changedFilesTruncated?: boolean;
	worktreeDiffStat?: FloatingHighlightsDiffStat;
	onOpenCodeChanges?: () => void;
	localNodeIdentity?: LocalDesktopNodeIdentity;
	projectTerminals?: readonly FloatingHighlightsTerminalItem[];
	onSelectTerminal?: (terminalId: string) => void;
	onNewProjectTerminal?: () => void;
	onKillTerminal?: (terminal: TerminalInfo) => void;
	onRestartTerminal?: (terminal: TerminalInfo) => void;
	onSelectChangedFile?: (path: string) => void;
	chatrooms?: readonly AgentChatroomSummary[];
	onSelectChatroom?: (room: string) => void;
	onSelectPeer?: (peer: CollaborationPeer) => void;
	onOpenMemory?: (scopeKey?: string) => void;
	projectKey?: string;
	projectName?: string;
	onChangeServiceTier?: (agentId: string, tier: ServiceTier) => void | Promise<void>;
	majorMode?: MajorMode;
	highlightsOpen?: boolean;
	onOpenHighlights?: () => void;
	onCloseHighlights?: () => void;
	onConnectProvider?: (providerId?: string) => void;
	onSubmitDraft?: (tabId: string, params: DraftThreadSubmitParams) => Promise<SendOutcome>;
	onOpenSpawnDialog?: (context?: OpenSpawnDialogContext) => void;
	terminals: ReadonlyMap<string, TerminalInfo>;
	agents?: ReadonlyMap<string, AgentInfo>;
	agentThreads?: ReadonlyMap<string, AgentThreadState>;
	agentMutationMeta?: ReadonlyMap<string, AgentMutationMeta>;
	learnedCommands?: readonly HarnessSlashCommand[];
	agentConnected?: boolean;
	agentActions?: AgentThreadActions;
	streamSource?: AgentStreamSource | null;
	storeOwnedOptimistic?: boolean;
	editors: EditorStore;
	editorSnapshot: EditorSnapshot;
	editorKeys: readonly string[];
	slots: TerminalSlots;
	theme: Theme;
	diffInline: boolean;
	onDiffInline: (inline: boolean) => void;
	onEditorSelectionChange?: (selection: CodeEditorSelection | null) => void;
	onAddToChat?: (selection: CodeContextSelection) => void;
	onAddToNewChat?: (selection: CodeContextSelection) => void;
	fileAgents?: FileAgents;
	documentMachines?: DocumentMachines;
	appSidebarVisible?: boolean;
	onFindInFiles?: (query: string) => void;
	surfaceChips?: readonly SurfaceContextChip[];
	onDismissSurfaceChip?: (id: string) => void;
	onConsumeSurfaceChips?: (chips: readonly SurfaceContextChip[]) => void;
	onSelectSurfaceChip?: (chip: SurfaceContextChip) => void;
	reviewComments?: readonly ReviewComment[];
	onAddReviewComment?: (comment: ReviewComment) => void;
	onRemoveReviewComment?: (id: string) => void;
	onClearReviewComments?: () => void;
	onSendReviewComments?: (prompt: string) => void | Promise<void>;
	sendingReviewComments?: boolean;
	onRefreshChanges?: () => void;
	onQuickOpen?: () => void;
	/** Shows the files of the place, from a mode whose sidebar does not list them. */
	onShowFiles?: () => void;
	actions: WorkspaceActions;
	onLayout: () => void;
}

function tabTitle(
	tab: WorkspaceTab,
	terminals: ReadonlyMap<string, TerminalInfo>,
	agents?: ReadonlyMap<string, AgentInfo>,
): { name: string; detail?: string; title: string } {
	if (tab.kind === "terminal") {
		const ids = tabTerminals(tab);
		const focused = terminals.get(tab.focused);
		const name = focused ? paneLabel(focused) : "Shell";
		return { name, detail: ids.length > 1 ? `Shell +${ids.length - 1}` : "Shell", title: focused?.cwd ?? name };
	}
	if (tab.kind === "agent") {
		const agent = agents?.get(tab.agentId);
		const name = agent ? agentLabel(agent) : "Agent";
		return { name, title: agent?.cwd ?? name };
	}
	if (tab.kind === "draft") return { name: "New Agent", title: tab.initialCwd ? `New Agent (${sanitize(tab.initialCwd)})` : "New Agent" };
	if (tab.kind === "browser") {
		const agent = agents?.get(tab.agentId);
		const name = agent ? `${agentLabel(agent)} Browser` : "Browser";
		return { name, detail: "CDP", title: name };
	}
	if (tab.kind === "desktop") return { name: "Desktop", detail: "RTC", title: `Remote Desktop (${tab.nodeId})` };
	const name = sanitize(baseName(tab.path));
	if (tab.kind === "lsp-target") return { name, detail: "read-only", title: sanitize(tab.path) };
	return tab.kind === "diff" ? { name, detail: diffKind(tab), title: sanitize(tab.path) } : { name, title: sanitize(tab.path) };
}

interface DragTarget {
	groupId: string;
	zone: DropZone;
	index?: number;
	preview: Box;
}

interface Menu {
	tabId: string;
	x: number;
	y: number;
}

interface TabRenameControl {
	renamingTerminalId: string | null;
	onCancelRename: () => void;
	onCommitRename: (terminalId: string, label: string | null) => void;
}

/** Whether a single-group workspace hides its `TabStrip` because top-bar chrome owns the strip. */
export function isTabStripHidden(ws: Workspace, group: Group, majorMode?: MajorMode): boolean {
	if (Object.keys(ws.groups).length > 1) return false;
	const active = activeTab(ws, group.id);
	const isThreadOrEmpty = !active || active.kind === "agent" || active.kind === "draft";
	if (majorMode === "agent") return isThreadOrEmpty;
	if (majorMode === "code") return active?.kind !== "terminal";
	return majorMode === "browser" || majorMode === "desktop";
}

export function WorkspaceView(props: WorkspaceViewProps) {
	const { ws, actions } = props;
	const root = useRef<HTMLDivElement>(null);
	const [groupElements] = useState(() => new Map<string, HTMLElement>());
	const [dragging, setDragging] = useState<string>();
	const [target, setTarget] = useState<DragTarget>();
	const [renamingTerminalId, setRenamingTerminalId] = useState<string | null>(null);
	const start = useRef<{ x: number; y: number } | null>(null);
	const tabMenu = useMenu();
	const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

	const groupCount = Object.keys(ws.groups).length;
	const activeTabId = activeTab(ws)?.id;
	const prevRenameContextRef = useRef({
		activeGroupId: ws.activeGroupId,
		activeTabId,
		majorMode: props.majorMode,
		groupCount,
	});
	useEffect(() => {
		const prev = prevRenameContextRef.current;
		const contextChanged =
			prev.activeGroupId !== ws.activeGroupId ||
			prev.activeTabId !== activeTabId ||
			prev.majorMode !== props.majorMode ||
			prev.groupCount !== groupCount;
		prevRenameContextRef.current = {
			activeGroupId: ws.activeGroupId,
			activeTabId,
			majorMode: props.majorMode,
			groupCount,
		};
		if (!renamingTerminalId) return;
		if (!props.terminals.has(renamingTerminalId) || contextChanged) {
			setRenamingTerminalId(null);
			return;
		}
		const tab = Object.values(ws.tabs).find((t): t is TerminalTab => t.kind === "terminal" && t.focused === renamingTerminalId);
		const group = tab ? groupOf(ws, tab.id) : undefined;
		if (!tab || !group || isTabStripHidden(ws, group, props.majorMode)) {
			setRenamingTerminalId(null);
		}
	}, [renamingTerminalId, props.terminals, ws, activeTabId, props.majorMode, groupCount]);

	useLayoutEffect(() => props.onLayout());

	const onStartRename = (terminalId: string) => {
		if (!actions.renamePane || !props.terminals.has(terminalId)) return;
		setRenamingTerminalId(terminalId);
	};
	const renameControl: TabRenameControl = {
		renamingTerminalId,
		onCancelRename: () => setRenamingTerminalId(null),
		onCommitRename: (terminalId, label) => {
			setRenamingTerminalId(null);
			actions.renamePane?.(terminalId, label);
		},
	};

	const openMenu = (at: Menu) => {
		const tab = ws.tabs[at.tabId];
		if (!tab) return;
		const terminal = tab.kind === "terminal" ? terminalMenuOf(tab, props, onStartRename) : undefined;
		tabMenu.open({
			anchor: { x: at.x, y: at.y },
			items: tabMenuItems(ws, at.tabId, actions, terminal, props.onAddToChat),
			label: "Tab",
			attrs: { "data-tab-menu": at.tabId },
		});
	};

	const locate = (point: { x: number; y: number }, tabId: string): DragTarget | undefined => {
		const view = root.current?.getBoundingClientRect();
		if (!view) return undefined;
		for (const [groupId, element] of groupElements) {
			const rect = element.getBoundingClientRect();
			const zone = dropZone(rect, point);
			if (!zone) continue;
			const group = ws.groups[groupId];
			if (!group) return undefined;
			const from = groupOf(ws, tabId);
			if (zone === "strip") {
				const tabs = [...element.querySelectorAll<HTMLElement>("[data-tab-id]")].filter((item) => item.dataset.tabId !== tabId);
				const index = tabs.filter((item) => {
					const box = item.getBoundingClientRect();
					return box.left + box.width / 2 < point.x;
				}).length;
				const after = tabs[index - 1]?.getBoundingClientRect();
				const before = tabs[index]?.getBoundingClientRect();
				const x = (after ? after.right : before ? before.left : rect.left) - view.left;
				return { groupId, zone, index, preview: { left: x - 1, top: rect.top - view.top + 4, width: 2, height: TAB_STRIP_HEIGHT - 8 } };
			}
			if (from?.id === groupId && (zone === "center" || group.tabOrder.length === 1)) return undefined;
			const fill = zonePreview(zone, rect);
			return {
				groupId,
				zone,
				preview: { left: rect.left - view.left + fill.left, top: rect.top - view.top + fill.top, width: fill.width, height: fill.height },
			};
		}
		return undefined;
	};

	const pointOf = (event: DragMoveEvent | DragEndEvent) =>
		start.current ? { x: start.current.x + event.delta.x, y: start.current.y + event.delta.y } : undefined;
	const clearDrag = () => {
		setDragging(undefined);
		setTarget(undefined);
		start.current = null;
	};
	const onDragStart = (event: DragStartEvent) => {
		const activator = event.activatorEvent as PointerEvent | MouseEvent;
		start.current = "clientX" in activator ? { x: activator.clientX, y: activator.clientY } : null;
		setDragging(String(event.active.id));
		tabMenu.close();
	};
	const onDragMove = (event: DragMoveEvent) => {
		const point = pointOf(event);
		setTarget(point ? locate(point, String(event.active.id)) : undefined);
	};
	const onDragEnd = (event: DragEndEvent) => {
		const point = pointOf(event);
		const tabId = String(event.active.id);
		const drop = point ? locate(point, tabId) : undefined;
		clearDrag();
		if (!drop) return;
		if (drop.zone === "strip") actions.move(tabId, drop.groupId, drop.index);
		else if (drop.zone === "center") actions.move(tabId, drop.groupId);
		else actions.split(tabId, drop.groupId, drop.zone);
		actions.resizeEnd();
	};

	const draggedTab = dragging ? ws.tabs[dragging] : undefined;
	const hasActiveAgentTab = Object.values(ws.groups).some((group) => activeTab(ws, group.id)?.kind === "agent");
	const hasVisibleTabStrip = Object.values(ws.groups).some((group) => !isTabStripHidden(ws, group, props.majorMode));
	const showWorkspaceInspector = props.majorMode === "agent" && Boolean(props.highlightsOpen) && !hasActiveAgentTab;
	const content = (
		<TerminalSlotsContext.Provider value={props.slots}>
			<DndContext sensors={sensors} onDragStart={onDragStart} onDragMove={onDragMove} onDragEnd={onDragEnd} onDragCancel={clearDrag}>
				<div ref={root} className="relative flex min-h-0 min-w-0 flex-1" data-workspace="">
					<SplitNode
						node={ws.root}
						path={[]}
						view={props}
						groupElements={groupElements}
						onMenu={openMenu}
						rename={renameControl}
						style={{ flex: "1 1 0%" }}
					/>
					{showWorkspaceInspector && (
						<FloatingHighlightsCard
							open
							onClose={() => props.onCloseHighlights?.()}
							{...opt({
								terminals: props.projectTerminals,
								home: props.home,
								onSelectTerminal: props.onSelectTerminal,
								onNewTerminal: props.onNewProjectTerminal,
								onKillTerminal: props.onKillTerminal,
								onRestartTerminal: props.onRestartTerminal,
								chatrooms: props.chatrooms,
								onSelectChatroom: props.onSelectChatroom,
								onOpenMemory: props.onOpenMemory,
								projectKey: props.projectKey,
								projectName: props.projectName,
								changedFiles: props.changedFileItems,
								changedFilesTruncated: props.changedFilesTruncated,
								worktreeDiffStat: props.worktreeDiffStat,
								onSelectChangedFile: props.onSelectChangedFile,
								onOpenCodeChanges: props.onOpenCodeChanges,
								nodeId: props.node,
								nodeName: props.nodeName,
								nodeView: props.nodeView,
								localNodeIdentity: props.localNodeIdentity,
								nodesClient: props.client,
							})}
							connected={Boolean(props.agentConnected ?? true)}
							forceSheet={groupCount > 1}
							{...(hasVisibleTabStrip ? { className: "top-12 max-h-[calc(100%-60px)]" } : {})}
						/>
					)}
					{target && (
						<div
							className={cn(
								"pointer-events-none absolute z-20",
								target.zone === "strip" ? "bg-accent" : "border-2 border-accent bg-accent-soft",
							)}
							style={target.preview}
							data-tab-drop={`${target.groupId}:${target.zone}`}
						/>
					)}
					{props.reviewComments && props.reviewComments.length > 0 && props.onSendReviewComments && props.onRemoveReviewComment && (
						<ReviewCommentsCard
							comments={props.reviewComments}
							onRemoveComment={props.onRemoveReviewComment}
							{...opt({ onClearComments: props.onClearReviewComments })}
							onSendToAgent={props.onSendReviewComments}
							sending={Boolean(props.sendingReviewComments)}
							className="absolute right-4 bottom-4 z-20"
						/>
					)}
				</div>
				<DragOverlay dropAnimation={null}>
					{draggedTab && (
						<div className="flex h-7 items-center gap-1.5 rounded-sm border border-line bg-page px-3 text-ui font-medium shadow-md">
							{tabTitle(draggedTab, props.terminals, props.agents).name}
						</div>
					)}
				</DragOverlay>
			</DndContext>
			{tabMenu.menu}
		</TerminalSlotsContext.Provider>
	);
	return props.streamSource !== undefined ? <AgentStreamProvider value={props.streamSource}>{content}</AgentStreamProvider> : content;
}

function SplitNode({
	node,
	path,
	view,
	groupElements,
	onMenu,
	rename,
	style,
}: {
	node: GroupTree;
	path: TreePath;
	view: WorkspaceViewProps;
	groupElements: Map<string, HTMLElement>;
	onMenu: (menu: Menu) => void;
	rename: TabRenameControl;
	style: CSSProperties;
}) {
	const [live, setLive] = useState<number>();
	if (node.type === "leaf") {
		const group = view.ws.groups[node.groupId];
		return group ? (
			<GroupPanel group={group} view={view} groupElements={groupElements} onMenu={onMenu} rename={rename} style={style} />
		) : null;
	}
	const ratio = live ?? node.ratio;
	const row = node.direction === "row";
	return (
		<div
			className={cn("flex min-h-0 min-w-0", row ? "flex-row" : "flex-col")}
			style={style}
			data-group-split={path.join("/")}
			data-direction={node.direction}
		>
			<SplitNode
				node={node.first}
				path={[...path, "first"]}
				view={view}
				groupElements={groupElements}
				onMenu={onMenu}
				rename={rename}
				style={{ flex: `${ratio} 1 0%` }}
			/>
			<GroupDivider
				row={row}
				ratio={node.ratio}
				onLive={setLive}
				onCommit={(next) => {
					setLive(undefined);
					if (next !== node.ratio) view.actions.setRatio(path, next);
					view.actions.resizeEnd();
				}}
			/>
			<SplitNode
				node={node.second}
				path={[...path, "second"]}
				view={view}
				groupElements={groupElements}
				onMenu={onMenu}
				rename={rename}
				style={{ flex: `${1 - ratio} 1 0%` }}
			/>
		</div>
	);
}

function GroupDivider({
	row,
	ratio,
	onLive,
	onCommit,
}: {
	row: boolean;
	ratio: number;
	onLive: (ratio: number | undefined) => void;
	onCommit: (ratio: number) => void;
}) {
	const drag = useRef<{ pointerId: number; total: number; origin: number; start: number; last: number; frame: number | null } | null>(null);
	const axis = (e: ReactPointerEvent<HTMLDivElement>) => (row ? e.clientX : e.clientY);

	const down = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0 || !event.currentTarget.parentElement) return;
		event.preventDefault();
		const box = event.currentTarget.parentElement.getBoundingClientRect();
		const total = (row ? box.width : box.height) - event.currentTarget.getBoundingClientRect()[row ? "width" : "height"];
		if (total <= 0) return;
		event.currentTarget.setPointerCapture?.(event.pointerId);
		drag.current = { pointerId: event.pointerId, total, origin: axis(event), start: ratio, last: ratio, frame: null };
	};
	const move = (event: ReactPointerEvent<HTMLDivElement>) => {
		const state = drag.current;
		if (!state || event.pointerId !== state.pointerId) return;
		state.last = clampRatio(state.start + (axis(event) - state.origin) / state.total);
		if (state.frame === null) {
			state.frame = requestAnimationFrame(() => {
				state.frame = null;
				onLive(state.last);
			});
		}
	};
	const finish = (commitStart: boolean, pointerId?: number) => {
		const state = drag.current;
		if (!state || (pointerId !== undefined && pointerId !== state.pointerId)) return;
		drag.current = null;
		if (state.frame !== null) cancelAnimationFrame(state.frame);
		onCommit(commitStart ? state.start : state.last);
	};
	const key = (event: KeyboardEvent<HTMLDivElement>) => {
		const step = event.shiftKey ? 0.2 : 0.05;
		const next =
			event.key === (row ? "ArrowLeft" : "ArrowUp")
				? ratio - step
				: event.key === (row ? "ArrowRight" : "ArrowDown")
					? ratio + step
					: event.key === "Home"
						? 0
						: event.key === "End"
							? 1
							: undefined;
		if (next === undefined) return;
		event.preventDefault();
		onCommit(clampRatio(next));
	};

	return (
		<div
			role="separator"
			aria-orientation={row ? "vertical" : "horizontal"}
			aria-label={row ? "Resize the groups side by side" : "Resize the groups above and below"}
			aria-valuenow={Math.round(ratio * 100)}
			aria-valuemin={15}
			aria-valuemax={85}
			tabIndex={0}
			onPointerDown={down}
			onPointerMove={move}
			onPointerUp={(e) => finish(false, e.pointerId)}
			onPointerCancel={() => finish(true)}
			onLostPointerCapture={(e) => finish(false, e.pointerId)}
			onDoubleClick={() => onCommit(0.5)}
			onKeyDown={key}
			data-group-divider=""
			className={cn(
				"relative shrink-0 touch-none bg-line outline-none hover:bg-line-strong focus-visible:bg-blue-glyph",
				row ? "w-[5px] cursor-col-resize" : "h-[5px] cursor-row-resize",
			)}
		/>
	);
}

function GroupPanel({
	group,
	view,
	groupElements,
	onMenu,
	rename,
	style,
}: {
	group: Group;
	view: WorkspaceViewProps;
	groupElements: Map<string, HTMLElement>;
	onMenu: (menu: Menu) => void;
	rename: TabRenameControl;
	style: CSSProperties;
}) {
	const { ws, actions } = view;
	const active = activeTab(ws, group.id);
	const focused = ws.activeGroupId === group.id;
	const multi = Object.keys(ws.groups).length > 1;
	const isThreadOrEmpty = !active || active.kind === "agent" || active.kind === "draft";
	const hideTabStrip = isTabStripHidden(ws, group, view.majorMode);
	const codePlaceholder = view.majorMode === "code" && !multi && isThreadOrEmpty;
	const listsFiles = view.majorMode === "code" || view.majorMode === "writing";
	const focusIfNeeded = () => {
		if (!focused) actions.focusGroup(group.id);
	};
	const ref = useCallback(
		(element: HTMLDivElement | null) => {
			if (!element) return;
			groupElements.set(group.id, element);
			return () => {
				if (groupElements.get(group.id) === element) groupElements.delete(group.id);
			};
		},
		[groupElements, group.id],
	);

	return (
		<div
			ref={ref}
			className="flex min-h-0 min-w-0 flex-col"
			style={style}
			onPointerDownCapture={focusIfNeeded}
			onFocusCapture={focusIfNeeded}
			data-group-id={group.id}
			data-group-focused={focused ? "" : undefined}
		>
			{!hideTabStrip && <TabStrip group={group} view={view} focused={focused && multi} onMenu={onMenu} rename={rename} />}
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-group-body={group.id}>
				{codePlaceholder ? (
					<EmptyCanvas
						attr="data-code-empty"
						hero={<KubaiCodeEmptyHero size={46} />}
						maxWidth="max-w-[320px]"
						message="Select a file or changed diff from the sidebar to inspect or edit."
						action={
							view.onQuickOpen && (
								<Button type="button" variant="secondary" onClick={view.onQuickOpen}>
									Open file
								</Button>
							)
						}
					/>
				) : active ? (
					<TabBody tab={active} groupId={group.id} view={view} focused={focused} />
				) : (
					<EmptyCanvas
						attr="data-group-empty"
						hero={<KubaiWorkspaceEmptyHero size={48} />}
						maxWidth="max-w-[340px]"
						message={
							listsFiles
								? "Nothing open here. Open a file from the sidebar, or start a terminal."
								: "Nothing open here. Files are listed in Code and Write."
						}
						action={
							<div className="flex flex-wrap justify-center gap-2">
								{!listsFiles && view.onShowFiles && (
									<Button type="button" variant="secondary" onClick={view.onShowFiles} data-show-files="">
										<Icon name="file" {...uiIcon(14)} />
										Show files in Code
									</Button>
								)}
								<Button type="button" variant="secondary" onClick={() => actions.newTerminal(group.id)}>
									<Icon name="plus" {...uiIcon(14)} />
									New terminal
								</Button>
							</div>
						}
					/>
				)}
			</div>
		</div>
	);
}

function EmptyCanvas({
	attr,
	hero,
	maxWidth,
	message,
	action,
}: {
	attr: string;
	hero: ReactNode;
	maxWidth: string;
	message: string;
	action?: ReactNode;
}) {
	return (
		<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-ui text-muted" {...{ [attr]: "" }}>
			{hero}
			<p className={cn(maxWidth, "leading-[1.5]")}>{message}</p>
			{action}
		</div>
	);
}

function ThreadTabShellBody({ tab, view }: { tab: AgentTab | DraftTab; view: WorkspaceViewProps }) {
	const isDraft = tab.kind === "draft";
	const agentId = !isDraft ? tab.agentId : undefined;
	const agent = agentId ? view.agents?.get(agentId) : undefined;
	const thread = agentId ? view.agentThreads?.get(agentId) : undefined;
	const telemetry = !isDraft ? agent?.telemetry : undefined;
	const serviceTier = !isDraft && isServiceTier(agent?.serviceTier) ? agent.serviceTier : undefined;
	const chatrooms = view.chatrooms ?? telemetry?.chatrooms;
	const mutationMeta = agentId ? view.agentMutationMeta?.get(agentId) : undefined;
	const availableCommands = useMemo(
		() =>
			resolveSlashCommands("agent", isDraft ? undefined : (thread?.availableCommands ?? thread?.lastKnownCommands), view.learnedCommands),
		[isDraft, thread?.availableCommands, thread?.lastKnownCommands, view.learnedCommands],
	);

	const isSpawning = isSpawningPhase(thread?.spawnPhase);
	const handleChangeServiceTier = useCallback(
		(tier: ServiceTier) => {
			if (!agentId || isSpawning) return;
			if (view.onChangeServiceTier) {
				try {
					void Promise.resolve(view.onChangeServiceTier(agentId, tier)).catch((err) => view.agentActions?.onError?.(err));
				} catch (err) {
					view.agentActions?.onError?.(err);
				}
				return;
			}
			const ch = view.channel as
				| { state?: { kind?: string }; request?: (type: string, body: Record<string, unknown>) => Promise<unknown> }
				| undefined;
			if (ch?.state?.kind === "ready" && typeof ch.request === "function") {
				try {
					void Promise.resolve(ch.request("agent.command", { agentId, command: { type: "set_service_tier", serviceTier: tier } })).catch(
						() => {},
					);
				} catch {}
			}
		},
		[agentId, isSpawning, view.agentActions, view.channel, view.onChangeServiceTier],
	);

	const hudContextValue = useMemo(
		() => ({
			...opt({ telemetry, serviceTier, chatrooms, onSelectChatroom: view.onSelectChatroom, onOpenMemory: view.onOpenMemory }),
			onChangeServiceTier: handleChangeServiceTier,
		}),
		[chatrooms, handleChangeServiceTier, serviceTier, telemetry, view.onOpenMemory, view.onSelectChatroom],
	);
	const aa = view.agentActions;
	const {
		node,
		nodeName,
		home,
		clientRole,
		files,
		onOpenSpawnDialog,
		changedFileItems,
		onSelectChangedFile,
		highlightsOpen,
		onOpenHighlights,
		onCloseHighlights,
		onConnectProvider,
		learnedCommands,
	} = view;
	const rememberedProjectId = agent ? view.agentProjectByKey?.[`${view.node}:${agent.agentId}`] : undefined;
	const hasActiveAgentTab = Object.values(view.ws.groups).some((group) => activeTab(view.ws, group.id)?.kind === "agent");
	const floatingInspectorOpen = view.majorMode === "agent" && Boolean(view.highlightsOpen) && !hasActiveAgentTab;
	const threadProps = {
		node,
		nodeName,
		home,
		clientRole,
		files,
		onOpenSpawnDialog,
		changedFileItems,
		changedFilesTruncated: view.changedFilesTruncated,
		worktreeDiffStat: view.worktreeDiffStat,
		onOpenCodeChanges: view.onOpenCodeChanges,
		localNodeIdentity: view.localNodeIdentity,
		nodeView: view.nodeView,
		nodesClient: view.client,
		onSelectChangedFile,
		highlightsOpen: isDraft ? floatingInspectorOpen : highlightsOpen,
		onOpenHighlights,
		onCloseHighlights,
		onConnectProvider,
		learnedCommands,
		mode: (isDraft ? "draft" : "agent") as "draft" | "agent",
		mountKey: tab.mountKey ?? tab.id,
		connected: Boolean(view.agentConnected),
		providers: view.modelProviders,
		checkouts: view.checkouts ?? [],
		activeWorktreePath: (isDraft ? tab.initialCwd : undefined) ?? view.activeWorktreePath,
		...(isDraft && tab.initialWorkspaceId ? { initialWorkspaceId: tab.initialWorkspaceId } : {}),
		...(view.availableNodes ? { availableNodes: view.availableNodes } : {}),
		...(view.onSelectDraftNode ? { onSelectNode: view.onSelectDraftNode } : {}),
		...(view.workspaces !== undefined ? { workspaces: view.workspaces } : {}),
		...(view.logicalProjects !== undefined ? { logicalProjects: view.logicalProjects } : {}),
		...(view.activeProjectId !== undefined ? { activeProjectId: view.activeProjectId } : {}),
		...(rememberedProjectId !== undefined ? { rememberedProjectId } : {}),
		...(view.onOpenProjectManager ? { onOpenProjectManager: view.onOpenProjectManager } : {}),
		...(view.bots !== undefined ? { bots: view.bots } : {}),
		...(view.onCreateWorkspace ? { onCreateWorkspace: view.onCreateWorkspace } : {}),
		onSubmitDraft: (params: DraftThreadSubmitParams) => (view.onSubmitDraft ? view.onSubmitDraft(tab.id, params) : Promise.resolve()),
		agent,
		thread,
		onChangeServiceTier: handleChangeServiceTier,
		availableCommands,
		storeOwnedOptimistic: Boolean(view.storeOwnedOptimistic),
		onAttach: (id: string) => aa?.attach(id),
		onDetach: (id: string) => aa?.detach(id),
		onCommand: (id: string, cmd: AgentCommand) => aa?.command(id, cmd) ?? Promise.resolve(),
		onRespond: (id: string, reqId: string, resp: AgentUIResponse) => aa?.respond(id, reqId, resp) ?? Promise.resolve(),
		onStop: (id: string, signal?: AgentSignal) => aa?.stop(id, signal) ?? Promise.resolve(),
		...opt({
			listFolders: view.listFolders,
			onPickNative: view.onPickNative,
			telemetry,
			serviceTier,
			chatrooms,
			onSelectChatroom: view.onSelectChatroom,
			onSelectPeer: view.onSelectPeer,
			mutationMeta,
			onLoadMore: aa?.loadMore,
			onReadEntry: aa?.readEntry,
			onReadContextDetails: aa?.readContextDetails,
			onPrewarm: aa?.prewarm,
			onStopTask: aa?.stopTask,
			onArchive: aa?.archive,
			onDelete: aa?.deleteSession,
			onDismissInterruption: aa?.dismissInterruption,
			onOpenBrowser: aa?.openBrowser,
			onOpenShell: aa?.openShell,
			streamSource: view.streamSource,
			projectTerminals: view.projectTerminals,
			onSelectTerminal: view.onSelectTerminal,
			onNewProjectTerminal: view.onNewProjectTerminal,
			onKillTerminal: view.onKillTerminal,
			onRestartTerminal: view.onRestartTerminal,
			surfaceChips: view.surfaceChips,
			onDismissSurfaceChip: view.onDismissSurfaceChip,
			onConsumeSurfaceChips: view.onConsumeSurfaceChips,
			onSelectSurfaceChip: view.onSelectSurfaceChip,
		}),
	};

	return (
		<div className="flex min-h-0 min-w-0 flex-1" data-tab-body={tab.id}>
			<HudTelemetryContext.Provider value={hudContextValue}>
				<ThreadTabShell {...threadProps} hideHeader />
			</HudTelemetryContext.Provider>
		</div>
	);
}

/** The innermost worktree that holds a file. */
function worktreeOf(checkouts: readonly Checkout[] | undefined, path: string): { path: string; branch?: string } | undefined {
	const found = (checkouts ?? []).flatMap((checkout) => checkout.worktrees).filter((worktree) => within(path, worktree.path));
	const best = found.sort((a, b) => b.path.length - a.path.length)[0];
	return best && { path: best.path, ...(best.branch ? { branch: best.branch } : {}) };
}

function TabBody({ tab, groupId, view, focused }: { tab: WorkspaceTab; groupId: string; view: WorkspaceViewProps; focused: boolean }) {
	const api = useContext(ApiContext);
	const { actions, terminals } = view;
	if (tab.kind === "agent" || tab.kind === "draft") return <ThreadTabShellBody key={tab.mountKey ?? tab.id} tab={tab} view={view} />;
	const wrap = (body: ReactNode, col = false) => (
		<div className={cn("flex min-h-0 min-w-0 flex-1", col && "flex-col")} data-tab-body={tab.id}>
			{body}
		</div>
	);
	if (tab.kind === "terminal") {
		return wrap(
			<TerminalSplitView
				tree={tab.panes}
				focused={tab.focused}
				onChange={(tree) => actions.setPanes(tab.id, tree)}
				onFocus={(id) => actions.focusPane(tab.id, id)}
				onSplit={(dir) => actions.splitPane(tab.id, dir)}
				onClose={(id) => actions.closePane(tab.id, id)}
				{...(actions.renamePane ? { onRename: (id: string, label: string | null) => actions.renamePane!(id, label) } : {})}
				label={(id) => {
					const t = terminals.get(id);
					return t ? paneLabel(t) : "Shell";
				}}
			/>,
		);
	}
	if (tab.kind === "browser") {
		return wrap(
			<BrowserTab
				key={tab.id}
				node={view.node}
				nodeName={view.nodeName}
				agentId={tab.agentId}
				channel={view.channel}
				agentRunning={view.agents?.get(tab.agentId)?.runState === "running"}
			/>,
		);
	}
	if (tab.kind === "desktop") {
		const mintIceServers = () => (api ? api.mintIceServers() : Promise.resolve({ iceServers: [], ttl: 0, provider: "none" }));
		return wrap(
			<DesktopTab
				key={tab.id}
				node={tab.nodeId}
				nodeName={view.nodeName}
				channel={view.channel}
				clientRole={view.clientRole}
				displayId={tab.displayId}
				mintIceServers={mintIceServers}
			/>,
		);
	}
	const editorTab = view.editorSnapshot.tabs.find((item) => item.key === tab.id);
	if (!editorTab)
		return <div className="flex flex-1 items-center justify-center text-ui text-muted">Opening {sanitize(baseName(tab.path))}…</div>;
	const { node, nodeName, home, editors: store, editorKeys: keys, theme, diffInline, onDiffInline } = view;
	return wrap(
		<EditorTabBody
			{...{ node, nodeName, home, store, keys, theme, diffInline, onDiffInline }}
			sourceGroupId={groupId}
			tab={editorTab}
			offline={view.editorSnapshot.offline === true}
			codeOnly={view.editorSnapshot.codeOnly === true}
			codeShell={view.majorMode === "code"}
			activePane={focused}
			onEdit={() => actions.promote(tab.id)}
			{...opt({
				onSelectionChange: view.onEditorSelectionChange,
				onAddToChat: view.onAddToChat,
				onAddToNewChat: view.onAddToNewChat,
				onFindInFiles: view.onFindInFiles,
				onAddReviewComment: view.onAddReviewComment,
				onRefreshChanges: view.onRefreshChanges,
				fileAgents: view.fileAgents,
				machines: view.documentMachines,
				appSidebarVisible: view.appSidebarVisible,
				worktree: worktreeOf(view.checkouts, editorTab.path),
				onShowDiff: view.onSelectChangedFile && (() => view.onSelectChangedFile!(editorTab.path)),
			})}
		/>,
		true,
	);
}

function TabStrip({
	group,
	view,
	focused,
	onMenu,
	rename,
}: {
	group: Group;
	view: WorkspaceViewProps;
	focused: boolean;
	onMenu: (menu: Menu) => void;
	rename: TabRenameControl;
}) {
	const { ws, actions } = view;
	const strip = useRef<HTMLDivElement>(null);
	const tabListRef = useRef<HTMLDivElement>(null);
	const active = activeTab(ws, group.id);
	const activeIdRef = useRef(group.activeTabId);
	activeIdRef.current = group.activeTabId;
	const multi = Object.keys(ws.groups).length > 1;

	useLayoutEffect(() => {
		scrollActiveTabIntoView(tabListRef.current, group.activeTabId);
	}, [group.activeTabId, group.tabOrder.length]);

	useEffect(() => {
		const list = tabListRef.current;
		if (!list || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			scrollActiveTabIntoView(list, activeIdRef.current);
		});
		observer.observe(list);
		return () => observer.disconnect();
	}, [group.tabOrder.length]);

	const focusTab = (index: number) => {
		const id = group.tabOrder[Math.max(0, Math.min(group.tabOrder.length - 1, index))];
		if (!id) return;
		actions.activate(id);
		requestAnimationFrame(() => strip.current?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(id)}"] [role="tab"]`)?.focus());
	};

	const keyDown = (event: KeyboardEvent<HTMLDivElement>, tabId: string) => {
		const at = group.tabOrder.indexOf(tabId);
		if (event.key === "ArrowRight") focusTab(at + 1);
		else if (event.key === "ArrowLeft") focusTab(at - 1);
		else if (event.key === "Home") focusTab(0);
		else if (event.key === "End") focusTab(group.tabOrder.length - 1);
		else if (event.key === "Delete") actions.close(tabId);
		else if (isMenuKey(event)) {
			const box = event.currentTarget.getBoundingClientRect();
			onMenu({ tabId, x: box.left, y: box.bottom });
		} else return;
		event.preventDefault();
	};

	return (
		<div
			ref={strip}
			style={{ height: TAB_STRIP_HEIGHT }}
			data-tab-strip={group.id}
			className={cn("flex shrink-0 items-stretch border-b border-line bg-sidebar", focused && "shadow-[inset_0_1.5px_0_var(--color-ink)]")}
		>
			<div
				ref={tabListRef}
				className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:thin]"
				role="group"
				aria-label="Tabs"
			>
				{group.tabOrder.map((id) => {
					const tab = ws.tabs[id];
					return tab ? (
						<TabItem key={id} tab={tab} active={group.activeTabId === id} view={view} onKeyDown={keyDown} onMenu={onMenu} rename={rename} />
					) : null;
				})}
			</div>
			{active?.kind === "file" && view.nodeView && view.majorMode !== "code" && (
				<div className="flex shrink-0 items-center px-1.5">
					<LspStatusPill
						nodeId={view.node}
						nodeView={view.nodeView}
						filePath={active.path}
						client={view.client}
						{...(view.clientRole ? { clientRole: view.clientRole } : {})}
					/>
				</div>
			)}
			{active?.kind === "terminal" && <TerminalActions tab={active} view={view} />}
			{active?.kind === "agent" &&
				!isSpawningPhase(view.agentThreads?.get(active.agentId)?.spawnPhase) &&
				(view.majorMode === undefined || multi) && <AgentActions tab={active} view={view} />}
			{group.tabOrder.length > 0 && (
				<IconButton
					type="button"
					className="flex w-8 shrink-0 items-center justify-center text-muted hover:bg-hover hover:text-ink"
					{...tip("New terminal here")}
					onClick={() => actions.newTerminal(group.id)}
					data-group-new-terminal={group.id}
					label="New terminal here"
				>
					<Icon name="plus" {...uiIcon(14)} />
				</IconButton>
			)}
		</div>
	);
}

function TerminalActions({ tab, view }: { tab: TerminalTab; view: WorkspaceViewProps }) {
	const terminal = view.terminals.get(tab.focused);
	const run = (command: TerminalCommand) => view.slots.command(tab.focused, command);
	return (
		<div className="flex shrink-0 items-stretch" role="group" aria-label="Terminal actions" data-terminal-actions={tab.id}>
			<StripButton label="Find" action="find" glyph="search" onClick={() => run("find")} id="find" />
			{terminal && !terminal.exited && <StripButton label="Upload files" glyph="upload" onClick={() => run("upload")} id="upload" />}
			<StripButton
				label="Split right"
				action="split.right"
				glyph="split-right"
				onClick={() => view.actions.splitPane(tab.id, "row")}
				id="split-right"
			/>
			<StripButton
				label="Split down"
				action="split.down"
				glyph="split-down"
				onClick={() => view.actions.splitPane(tab.id, "column")}
				id="split-down"
			/>
			<span className="my-2.5 w-px bg-line" aria-hidden="true" />
		</div>
	);
}

const STRIP_ICON_BUTTON =
	"flex w-7 shrink-0 items-center justify-center text-muted outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-blue-glyph disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted";

function AgentStripButton({
	label,
	icon,
	disabled,
	onClick,
	attr,
}: {
	label: string;
	icon: "globe" | "terminal";
	disabled: boolean;
	onClick: () => void;
	attr: string;
}) {
	return (
		<IconButton
			type="button"
			disabled={disabled}
			className={STRIP_ICON_BUTTON}
			{...tip(label)}
			onClick={onClick}
			{...{ [attr]: "" }}
			label={label}
		>
			<Icon name={icon} {...uiIcon(14)} />
		</IconButton>
	);
}

function AgentActions({ tab, view }: { tab: AgentTab; view: WorkspaceViewProps }) {
	const api = useContext(ApiContext);
	const thread = view.agentThreads?.get(tab.agentId);
	if (isSpawningPhase(thread?.spawnPhase)) return null;
	const agent = view.agents?.get(tab.agentId);
	if (!agent) return null;
	const runState = resolveTurnRunState(thread?.runState, agent.runState);
	const running = runState === "running" || runState === "waiting_approval" || runState === "queued";
	const connected = Boolean(view.agentConnected);
	const aa = view.agentActions;
	const botNameOf = createBotNameLookup(view.bots);
	const actor = deriveAgentActor(agent, botNameOf);
	const isOwner = view.clientRole === "admin";
	const assignmentBots = view.bots ?? [];
	const assignment: AgentBotAssignmentProps | undefined =
		api && isOwner && connected && (actor.kind === "bot" ? Boolean(view.client) : assignmentBots.length > 0)
			? {
					node: view.node,
					agent,
					runState,
					rosterRunState: agent.runState,
					connected,
					isOwner,
					cloudCapable: hasCloudCapability(view.nodeView),
					bots: assignmentBots,
					...(view.client ? { nodeClient: view.client } : {}),
					...(agent.controller?.scratchRestricted !== undefined ? { scratchRestricted: agent.controller.scratchRestricted } : {}),
					...(view.logicalProjects !== undefined ? { logicalProjects: view.logicalProjects } : {}),
					...(view.activeProjectId !== undefined ? { activeProjectId: view.activeProjectId } : {}),
					...(view.agentProjectByKey?.[`${view.node}:${agent.agentId}`] !== undefined
						? { rememberedProjectId: view.agentProjectByKey[`${view.node}:${agent.agentId}`] }
						: {}),
					checkouts: view.checkouts ?? [],
					...(view.client ? { onTakeOver: () => view.client?.agentTakeOver(view.node, agent.agentId, agent.sessionId) } : {}),
					api,
				}
			: undefined;
	return (
		<div className="flex shrink-0 items-stretch" role="group" aria-label="Agent actions" data-agent-actions={tab.id}>
			{aa?.openBrowser && (
				<AgentStripButton
					label="Open BrowserTab"
					icon="globe"
					disabled={!connected}
					onClick={() => aa.openBrowser?.(agent.agentId)}
					attr="data-open-browser-tab"
				/>
			)}
			{aa?.openShell && (
				<AgentStripButton
					label="Open auxiliary ShellTab"
					icon="terminal"
					disabled={!connected}
					onClick={() => aa.openShell?.()}
					attr="data-open-shell-tab"
				/>
			)}
			<AgentOverflowMenu
				agent={agent}
				home={view.home}
				connected={connected}
				running={running}
				triggerClassName={STRIP_ICON_BUTTON}
				compacting={Boolean(thread?.compacting || view.agentMutationMeta?.get(tab.agentId)?.compactingSince)}
				onCommand={(id, cmd) => aa?.command(id, cmd) ?? Promise.resolve()}
				onStop={(id, signal) => aa?.stop(id, signal) ?? Promise.resolve()}
				{...(assignment ? { assignment } : {})}
				{...opt({ onArchive: aa?.archive, onDelete: aa?.deleteSession, onError: aa?.onError })}
			/>
			<span className="my-2.5 w-px bg-line" aria-hidden="true" />
		</div>
	);
}

function StripButton({
	label,
	action,
	glyph,
	onClick,
	id,
}: {
	label: string;
	action?: ActionId;
	glyph: MenuGlyph;
	onClick: () => void;
	id: string;
}) {
	return (
		<IconButton
			type="button"
			className="flex w-7 shrink-0 items-center justify-center text-muted hover:bg-hover hover:text-ink"
			{...tip(label, action)}
			onMouseDown={(e) => e.preventDefault()}
			onClick={onClick}
			data-terminal-action={id}
			label={label}
		>
			<MenuIcon glyph={glyph} />
		</IconButton>
	);
}

const TAB_KIND_ICON: Partial<Record<WorkspaceTab["kind"], "sparkle" | "branch" | "globe" | "device">> = {
	draft: "sparkle",
	diff: "branch",
	browser: "globe",
	desktop: "device",
};

function TabItem({
	tab,
	active,
	view,
	onKeyDown,
	onMenu,
	rename,
}: {
	tab: WorkspaceTab;
	active: boolean;
	view: WorkspaceViewProps;
	onKeyDown: (event: KeyboardEvent<HTMLDivElement>, tabId: string) => void;
	onMenu: (menu: Menu) => void;
	rename: TabRenameControl;
}) {
	const { actions } = view;
	const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: tab.id });
	const wrapperRef = useRef<HTMLDivElement | null>(null);
	const restoreFrameRef = useRef<number | null>(null);
	const setRef = useCallback(
		(element: HTMLDivElement | null) => {
			wrapperRef.current = element;
			setNodeRef(element);
		},
		[setNodeRef],
	);
	useEffect(
		() => () => {
			if (restoreFrameRef.current !== null) cancelAnimationFrame(restoreFrameRef.current);
		},
		[],
	);
	const scheduleFocusRestore = () => {
		if (restoreFrameRef.current !== null) cancelAnimationFrame(restoreFrameRef.current);
		restoreFrameRef.current = requestAnimationFrame(() => {
			restoreFrameRef.current = null;
			const tabWrapper = wrapperRef.current;
			if (!tabWrapper || !tabWrapper.isConnected) return;
			const activeEl = document.activeElement;
			if (!activeEl || activeEl === document.body || tabWrapper.contains(activeEl)) {
				tabWrapper.querySelector<HTMLElement>('[role="tab"]')?.focus();
			}
		});
	};
	const { name, detail, title } = tabTitle(tab, view.terminals, view.agents);
	const editorTab = tab.kind === "file" ? view.editorSnapshot.tabs.find((item) => item.key === tab.id) : undefined;
	const dirty = editorTab ? isDirty(editorTab) : false;
	const mark =
		tab.kind === "terminal"
			? strongestMark(tabTerminals(tab).map((id) => paneMark(view.terminals.get(id))))
			: tab.kind === "agent"
				? agentMark(view.agents?.get(tab.agentId))
				: undefined;
	const preview = tab.kind === "file" && tab.preview;
	const isRenaming = tab.kind === "terminal" && rename.renamingTerminalId === tab.focused;
	const { role: _role, "aria-roledescription": _description, tabIndex: _tabIndex, ...dragAttributes } = attributes;

	return (
		<div
			ref={setRef}
			className={cn(
				"group relative flex max-w-[220px] shrink-0 items-center border-r border-line text-meta",
				active ? "bg-page font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
				isDragging && "opacity-40",
			)}
			onKeyDown={(event) => onKeyDown(event, tab.id)}
			onContextMenu={(event) => {
				event.preventDefault();
				onMenu({ tabId: tab.id, x: event.clientX, y: event.clientY });
			}}
			onAuxClick={(event) => {
				if (event.button === 1) actions.close(tab.id);
			}}
			data-tab-id={tab.id}
			data-tab-kind={tab.kind}
			data-preview={preview ? "" : undefined}
			data-pinned={tab.pinned ? "" : undefined}
			data-dirty={dirty ? "" : undefined}
		>
			{isRenaming ? (
				<div className="flex h-full min-w-0 items-center gap-1.5 pr-1 pl-2.5" data-tab-renaming={tab.focused}>
					{tab.pinned && <PinGlyph />}
					{mark && <StatusGlyph mark={mark} />}
					<InlineRename
						initial={view.terminals.get(tab.focused)?.label ?? name}
						label={`Rename ${name}`}
						className="h-5 w-[120px] text-meta"
						onCommit={(next) => {
							rename.onCommitRename(tab.focused, next);
							scheduleFocusRestore();
						}}
						onCancel={() => {
							rename.onCancelRename();
							scheduleFocusRestore();
						}}
					/>
				</div>
			) : (
				<Pressable
					type="button"
					role="tab"
					aria-selected={active}
					tabIndex={active ? 0 : -1}
					className="flex h-full min-w-0 shrink items-center gap-1.5 pr-1 pl-2.5 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-blue-glyph"
					{...tip(title)}
					onClick={() => actions.activate(tab.id)}
					onDoubleClick={() => preview && actions.promote(tab.id)}
					{...dragAttributes}
					{...listeners}
				>
					{tab.pinned && <PinGlyph />}
					{mark ? (
						<StatusGlyph mark={mark} />
					) : tab.kind === "file" || tab.kind === "lsp-target" ? (
						<FileTypeIcon path={tab.path} size={14} />
					) : (
						<Icon name={TAB_KIND_ICON[tab.kind] ?? "file"} {...uiIcon(14)} className="shrink-0" />
					)}
					<span className={cn("min-w-0 truncate", preview && "italic")}>{name}</span>
					{detail && <span className="shrink-0 text-meta text-muted">{detail}</span>}
				</Pressable>
			)}
			<IconButton
				type="button"
				tabIndex={-1}
				className="mr-1 flex size-5 shrink-0 items-center justify-center rounded-sm hover:bg-hover"
				{...tip(dirty ? "Close (unsaved)" : "Close", "tab.close")}
				onClick={() => actions.close(tab.id)}
				data-tab-close={tab.id}
				label={dirty ? `Close ${name} (unsaved)` : `Close ${name}`}
			>
				{dirty ? (
					<>
						<span className="size-2 rounded-full bg-ink group-hover:hidden" aria-hidden="true" data-dirty-marker="" />
						<Icon name="close" {...uiIcon(14)} className="hidden group-hover:block" />
					</>
				) : (
					<Icon name="close" {...uiIcon(14)} className={cn(!active && "opacity-0 group-hover:opacity-100")} />
				)}
			</IconButton>
		</div>
	);
}

function PinGlyph() {
	return (
		<svg width="11" height="11" viewBox="0 0 12 12" className="shrink-0" aria-label="Pinned" role="img">
			<path d="M4.5 1.5h3l-.5 3 2 2H3l2-2zM6 6.5v4" fill="none" stroke="currentColor" strokeWidth="1.2" />
		</svg>
	);
}

const SPLITS: readonly [Side, string][] = [
	["right", "Move Tab to Split Right"],
	["left", "Move Tab to Split Left"],
	["down", "Move Tab to Split Down"],
	["up", "Move Tab to Split Up"],
];

export interface TerminalMenu {
	exited: boolean;
	offersFit?: boolean;
	rename?: () => void;
	run: (command: TerminalCommand) => void;
}

function terminalMenuOf(
	tab: TerminalTab,
	view: WorkspaceViewProps,
	onStartRename?: (terminalId: string) => void,
): TerminalMenu | undefined {
	const terminal = view.terminals.get(tab.focused);
	if (!terminal) return undefined;
	const exited = terminal.exited !== undefined;
	return {
		exited,
		offersFit: !exited && view.slots.offersFit(tab.focused),
		...(view.actions.renamePane && onStartRename ? { rename: () => onStartRename(tab.focused) } : {}),
		run: (command) => void view.slots.command(tab.focused, command),
	};
}

const withShortcut = (action: ActionId): { shortcut?: string } => {
	const keys = actionShortcut(action);
	return keys ? { shortcut: keys } : {};
};

export function tabMenuItems(
	ws: Workspace,
	tabId: string,
	actions: WorkspaceActions,
	terminal?: TerminalMenu,
	onAddToChat?: (selection: CodeContextSelection) => void,
): MenuEntry[] {
	const tab = ws.tabs[tabId]!;
	const group = groupOf(ws, tab.id)!;
	const alone = group.tabOrder.length === 1;
	const others = group.tabOrder.some((id) => id !== tab.id && !ws.tabs[id]?.pinned);
	const codeChat: MenuEntry[] =
		onAddToChat && (tab.kind === "file" || tab.kind === "diff" || tab.kind === "lsp-target")
			? [{ id: "add-to-chat", label: "Add to Chat", icon: "chatPlus", run: () => onAddToChat({ path: tab.path }) }, "separator"]
			: [];
	const own: MenuEntry[] = terminal
		? [
				...(terminal.rename ? [{ id: "rename", label: "Rename…", icon: "pencil" as const, run: () => terminal.rename!() }] : []),
				{ id: "find", label: "Find", icon: "search", run: () => terminal.run("find"), ...withShortcut("find") },
				...(terminal.exited ? [] : [{ id: "upload", label: "Upload Files…", icon: "upload" as const, run: () => terminal.run("upload") }]),
				...(terminal.offersFit ? [{ id: "fit", label: "Fit Here", run: () => terminal.run("fit") }] : []),
				{
					id: "split-pane-right",
					label: "Split Terminal Right",
					icon: "split-right",
					run: () => actions.splitPane(tab.id, "row"),
					...withShortcut("split.right"),
				},
				{
					id: "split-pane-down",
					label: "Split Terminal Down",
					icon: "split-down",
					run: () => actions.splitPane(tab.id, "column"),
					...withShortcut("split.down"),
				},
				"separator",
			]
		: codeChat;
	const kill: MenuEntry[] = terminal
		? [
				"separator",
				{
					id: "kill",
					label: terminal.exited ? "Remove Terminal…" : "Kill Terminal…",
					icon: terminal.exited ? "trash" : "kill",
					danger: true,
					run: () => terminal.run("kill"),
				},
			]
		: [];
	return [
		...own,
		...(alone
			? []
			: [
					...SPLITS.map(
						([side, label]): MenuEntry => ({
							id: `split-${side}`,
							label,
							icon: side === "left" || side === "right" ? "split-right" : "split-down",
							run: () => actions.split(tab.id, group.id, side),
						}),
					),
					"separator" as const,
				]),
		{ id: "pin", label: tab.pinned ? "Unpin" : "Pin", icon: "pin", run: () => actions.setPinned(tab.id, !tab.pinned) },
		...(tab.kind === "file" || tab.kind === "diff" || tab.kind === "lsp-target"
			? [{ id: "copy-path", label: "Copy Path", icon: "copy" as const, run: () => void copyText(tab.path) }]
			: []),
		"separator",
		{ id: "close", label: "Close", icon: "close", run: () => actions.close(tab.id), ...withShortcut("tab.close") },
		...(others ? [{ id: "close-others", label: "Close Others", run: () => actions.closeOthers(tab.id) }] : []),
		...kill,
	];
}
