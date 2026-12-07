/**
 * One place's workspace (a worktree, or a node's "Other") on screen: its group split tree with dividers, and each group's tab strip and active tab.
 * Terminal tabs draw only slots (`TerminalSplitView`); the terminal layer draws the terminals over them.
 *
 * - **Dividers** follow the pointer live and commit their ratio on release, which is also when terminals send their
 *   sizes to the node (`TerminalSlots.resizeEnd`).
 * - **Dragging a tab** (with `@dnd-kit/core`, past 4 px): onto a strip it reorders or moves there, into the outer 20%
 *   of a group's body it splits that edge, into the rest of the body it moves into the group (`drop-zone.ts`).
 * - **Tab strips** are tab lists: arrows move between tabs, Home and End, Delete closes, Shift+F10 or the context
 *   menu key opens the tab's menu (Move Tab to Split Right/Left/Down/Up, Pin, Close, Close Others).
 * - **Terminal & agent actions:** while a group's active tab is a terminal or agent, its strip ends in that tab's
 *   compact icon actions before the group's "+" (terminals: Find, Upload, Split Right, Split Down through
 *   `TerminalSlots.command`; agents: Browser, Shell, and the `⋯` overflow menu). Neither tab has a toolbar of its own.
 *
 * After Orca's tab groups (`src/renderer/src/components/tab-group/`: `TabGroupSplitNodeTree.tsx`,
 * `TabGroupPanel.tsx`, `useTabDragSplit.ts`; MIT, Copyright (c) 2026 Lovecast Inc.; see ORCA-LICENSE); pika's own code.
 */

import { DndContext, DragOverlay, PointerSensor, useDraggable, useSensor, useSensors, type DragEndEvent, type DragMoveEvent, type DragStartEvent } from "@dnd-kit/core";
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Icon } from "../../components/icons";
import { KubaiCodeEmptyHero, KubaiWorkspaceEmptyHero } from "../../components/KubaiIcons";
import { BUTTON, cx } from "../../components/ui";
import { ApiContext } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import type { Theme } from "../../lib/theme";
import type { NodeChannel } from "../channel";
import { agentLabel, isSpeculativeAgentId, paneLabel, type AgentThreadState } from "../client";
import { isMenuKey, MenuIcon, useMenu, type MenuEntry, type MenuGlyph } from "../chrome/Menu";
import { tip } from "../chrome/Tooltips";
import { actionShortcut, type ActionId } from "../keys";
import { sanitize, type AgentCommand, type AgentInfo, type AgentSignal, type AgentStopTaskResult, type AgentUIResponse, type Checkout, type ClientRole, type StopTaskTarget, type TerminalInfo } from "../contract";
import { isDirty, type EditorSnapshot, type EditorStore } from "../editor";
import type { AgentMutationMeta } from "../optimistic-ledger";
import { resolveSlashCommands } from "../slash-commands";
import type { CodeEditorSelection } from "../CodeEditor";
import { EditorTabBody, diffKind } from "../FilePanel";
import { baseName, type NodeFiles } from "../files";
import { BrowserTab } from "../panes/BrowserTab";
import { DesktopTab } from "../panes/DesktopTab";
import { TerminalSplitView } from "../panes/TerminalSplitView";
import { TerminalSlotsContext, type TerminalCommand, type TerminalSlots } from "../panes/slot-contract";
import type { PaneDirection, PaneTree } from "../panes/pane-tree";
import { AgentStreamProvider, type AgentStreamSource } from "./AgentStreamContext";
import { AgentOverflowMenu } from "./AgentThreadView";
import type { HarnessChangedFileSummary, HarnessSlashCommand } from "./ComposerDock";
import { ReviewCommentsCard } from "./DiffReviewControls";
import type { DraftThreadSubmitParams } from "./DraftThreadView";
import { ThreadTabShell } from "./ThreadTabShell";
import type { FloatingHighlightsChangedFile } from "./FloatingHighlightsCard";
import { HudTelemetryContext } from "./hud/HudTelemetryContext";
import { isServiceTier, type AgentChatroomSummary, type AgentTelemetrySnapshot, type ServiceTier } from "./hud/types";
import type { MajorMode } from "./majorMode";
import type { HarnessModelProvider } from "./modelPreferences";
import type { ReviewComment } from "./reviewComments";
import { dropZone, TAB_STRIP_HEIGHT, zonePreview, type Box, type DropZone } from "./drop-zone";
import { clampRatio, type GroupTree, type Side, type TreePath } from "./layout-tree";
import { activeTab, groupOf, tabTerminals, type AgentTab, type DraftTab, type Group, type TerminalTab, type Workspace, type WorkspaceTab } from "./model";
import { agentMark, paneMark, StatusGlyph, strongestMark } from "./status";

export interface WorkspaceActions {
	activate(tabId: string): void;
	focusGroup(groupId: string): void;
	/** Closes a tab (asking first when it has unsaved edits). */
	close(tabId: string): void;
	closeOthers(tabId: string): void;
	setPinned(tabId: string, pinned: boolean): void;
	/** Moves a tab within or between groups, at `index` (after the target's active tab without one). */
	move(tabId: string, groupId: string, index?: number): void;
	/** Moves a tab into a new group on `side` of `groupId`. */
	split(tabId: string, groupId: string, side: Side): void;
	setRatio(path: TreePath, ratio: number): void;
	/** A terminal tab's new pane tree (a divider or a moved pane). */
	setPanes(tabId: string, tree: PaneTree): void;
	focusPane(tabId: string, terminalId: string): void;
	splitPane(tabId: string, direction: PaneDirection): void;
	closePane(tabId: string, terminalId: string): void;
	newTerminal(groupId: string): void;
	/** An edited preview is kept. */
	promote(tabId: string): void;
	/** Tells the terminals their slots may have moved, and that a resize ended. */
	resizeEnd(): void;
}

export interface AgentThreadActions {
	attach(agentId: string): void;
	detach(agentId: string): void;
	loadMore?(agentId: string, beforeEntryId: string): Promise<void>;
	readEntry?(agentId: string, entryId: string): Promise<string>;
	command(agentId: string, command: AgentCommand): Promise<void>;
	prewarm?(agentId: string): void;
	respond(agentId: string, requestId: string, response: AgentUIResponse): Promise<void>;
	stop(agentId: string, signal?: AgentSignal): Promise<void>;
	stopTask?(agentId: string, target: StopTaskTarget): Promise<AgentStopTaskResult>;
	archive?(agentId: string, archived: boolean): Promise<void>;
	deleteSession?(agent: AgentInfo): void;
	openBrowser?(agentId: string): void;
	openShell?(): void;
	onError?(error: unknown): void;
}

export interface WorkspaceViewProps {
	node: string;
	nodeName: string;
	home: string;
	ws: Workspace;
	channel?: NodeChannel;
	clientRole?: ClientRole;
	checkouts?: readonly Checkout[];
	activeWorktreePath?: string;
	files?: NodeFiles;
	/** Optional folder listing callback forwarded to `DraftThreadView`. */
	listFolders?: (dir: string) => Promise<string[]>;
	/** Native OS directory picker callback (ONLY when targeting the verified local Desktop node). */
	onPickNative?: (defaultPath?: string) => Promise<string | null>;
	modelProviders?: readonly HarnessModelProvider[];
	changedFiles?: HarnessChangedFileSummary;
	changedFileItems?: readonly FloatingHighlightsChangedFile[];
	onSelectChangedFile?: (path: string) => void;
	/** Optional live chatrooms surfaced in the top-right Highlights panel. */
	chatrooms?: readonly AgentChatroomSummary[];
	onSelectChatroom?: (room: string) => void;
	/** Optional Service Tier update handler (`standard` | `fast` | `flex`). */
	onChangeServiceTier?: (agentId: string, tier: ServiceTier) => void | Promise<void>;
	majorMode?: MajorMode;
	highlightsOpen?: boolean;
	onOpenHighlights?: () => void;
	onCloseHighlights?: () => void;
	onReviewChanges?: () => void;
	onConnectProvider?: (providerId?: string) => void;
	onSubmitDraft?: (tabId: string, params: DraftThreadSubmitParams) => Promise<void>;
	onOpenSpawnDialog?: () => void;
	terminals: ReadonlyMap<string, TerminalInfo>;
	agents?: ReadonlyMap<string, AgentInfo>;
	agentThreads?: ReadonlyMap<string, AgentThreadState>;
	/** Per-agent optimistic mutation metadata from `NodesClient`'s `OptimisticLedger`. */
	agentMutationMeta?: ReadonlyMap<string, AgentMutationMeta>;
	/** Tier 1 learned agent slash commands for instant 0ms `/` autocomplete on Draft & unhydrated threads. */
	learnedCommands?: readonly HarnessSlashCommand[];
	agentConnected?: boolean;
	agentActions?: AgentThreadActions;
	/** Optional isolated stream store source (`NodesClient`); falls back to enclosing `AgentStreamProvider` / `WorkspaceRuntime`. */
	streamSource?: AgentStreamSource | null;
	/** True when `agentActions.command` persists optimistic prompts in `NodesClient` (`AgentThreadState.optimisticPrompts`). */
	storeOwnedOptimistic?: boolean;
	/** True when the connected daemon advertises `"agent.atomic_config"`, enabling 1-RPC `set_model` with `thinking`. */
	supportsAtomicConfig?: boolean;
	editors: EditorStore;
	editorSnapshot: EditorSnapshot;
	/** Every editor key open on the node, for Monaco's models. */
	editorKeys: readonly string[];
	slots: TerminalSlots;
	theme: Theme;
	diffInline: boolean;
	onDiffInline: (inline: boolean) => void;
	/** Non-empty Monaco selection emitted for Composer Context Chips. */
	onEditorSelectionChange?: (selection: CodeEditorSelection | null) => void;
	/** Batched inline review comments across open diff tabs. */
	reviewComments?: readonly ReviewComment[];
	onAddReviewComment?: (comment: ReviewComment) => void;
	onRemoveReviewComment?: (id: string) => void;
	onClearReviewComments?: () => void;
	onSendReviewComments?: (prompt: string) => void | Promise<void>;
	sendingReviewComments?: boolean;
	onRefreshChanges?: () => void;
	onQuickOpen?: () => void;
	actions: WorkspaceActions;
	/** Called after every layout this view commits, so terminals can follow slots that moved without resizing. */
	onLayout: () => void;
}

/** A tab's title, icon, and status. */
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
	if (tab.kind === "draft") {
		return { name: "New thread", title: tab.initialCwd ? `New thread (${sanitize(tab.initialCwd)})` : "New thread" };
	}
	if (tab.kind === "browser") {
		const agent = agents?.get(tab.agentId);
		const name = agent ? `${agentLabel(agent)} Browser` : "Browser";
		return { name, detail: "CDP", title: name };
	}
	if (tab.kind === "desktop") {
		return { name: "Desktop", detail: "RTC", title: `Remote Desktop (${tab.nodeId})` };
	}
	const name = sanitize(baseName(tab.path));
	return tab.kind === "diff" ? { name, detail: diffKind(tab), title: sanitize(tab.path) } : { name, title: sanitize(tab.path) };
}

interface DragTarget {
	groupId: string;
	zone: DropZone;
	/** For a strip: where among the group's tabs (without the dragged one) it goes. */
	index?: number;
	/** The preview, relative to the workspace. */
	preview: Box;
}

interface Menu {
	tabId: string;
	x: number;
	y: number;
}

export function WorkspaceView(props: WorkspaceViewProps) {
	const { ws, actions } = props;
	const root = useRef<HTMLDivElement>(null);
	const [groupElements] = useState(() => new Map<string, HTMLElement>());
	const [dragging, setDragging] = useState<string>();
	const [target, setTarget] = useState<DragTarget>();
	const start = useRef<{ x: number; y: number } | null>(null);
	const tabMenu = useMenu();
	const openMenu = (at: Menu) => {
		const tab = ws.tabs[at.tabId];
		if (!tab) return;
		const terminal = tab.kind === "terminal" ? terminalMenuOf(tab, props) : undefined;
		tabMenu.open({ anchor: { x: at.x, y: at.y }, items: tabMenuItems(ws, at.tabId, actions, terminal), label: "Tab", attrs: { "data-tab-menu": at.tabId } });
	};
	const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

	useLayoutEffect(() => props.onLayout());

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
			// A group's only tab dropped on its own body changes nothing.
			if (from?.id === groupId && (zone === "center" || group.tabOrder.length === 1)) return undefined;
			const fill = zonePreview(zone, rect);
			return { groupId, zone, preview: { left: rect.left - view.left + fill.left, top: rect.top - view.top + fill.top, width: fill.width, height: fill.height } };
		}
		return undefined;
	};

	const pointOf = (event: DragMoveEvent | DragEndEvent) => (start.current ? { x: start.current.x + event.delta.x, y: start.current.y + event.delta.y } : undefined);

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
		setDragging(undefined);
		setTarget(undefined);
		start.current = null;
		if (!drop) return;
		if (drop.zone === "strip") actions.move(tabId, drop.groupId, drop.index);
		else if (drop.zone === "center") actions.move(tabId, drop.groupId);
		else actions.split(tabId, drop.groupId, drop.zone);
		actions.resizeEnd();
	};
	const onDragCancel = () => {
		setDragging(undefined);
		setTarget(undefined);
		start.current = null;
	};

	const draggedTab = dragging ? ws.tabs[dragging] : undefined;

	const content = (
		<TerminalSlotsContext.Provider value={props.slots}>
			<DndContext sensors={sensors} onDragStart={onDragStart} onDragMove={onDragMove} onDragEnd={onDragEnd} onDragCancel={onDragCancel}>
				<div ref={root} className="relative flex min-h-0 min-w-0 flex-1" data-workspace="">
					<SplitNode node={ws.root} path={[]} view={props} groupElements={groupElements} onMenu={openMenu} style={{ flex: "1 1 0%" }} />
					{target && (
						<div
							className={cx("pointer-events-none absolute z-20", target.zone === "strip" ? "bg-accent" : "border-2 border-accent bg-accent-soft")}
							style={{ left: target.preview.left, top: target.preview.top, width: target.preview.width, height: target.preview.height }}
							data-tab-drop={`${target.groupId}:${target.zone}`}
						/>
					)}
					{props.reviewComments && props.reviewComments.length > 0 && props.onSendReviewComments && props.onRemoveReviewComment && (
						<ReviewCommentsCard
							comments={props.reviewComments}
							onRemoveComment={props.onRemoveReviewComment}
							{...(props.onClearReviewComments ? { onClearComments: props.onClearReviewComments } : {})}
							onSendToAgent={props.onSendReviewComments}
							sending={Boolean(props.sendingReviewComments)}
							className="absolute right-4 bottom-4 z-20"
						/>
					)}
				</div>
				<DragOverlay dropAnimation={null}>
					{draggedTab && (
						<div className="flex h-8 items-center gap-1.5 rounded-sm border border-line bg-page px-3 text-[12.5px] font-medium shadow-md">
							{tabTitle(draggedTab, props.terminals, props.agents).name}
						</div>
					)}
				</DragOverlay>
			</DndContext>
			{tabMenu.menu}
		</TerminalSlotsContext.Provider>
	);

	return props.streamSource !== undefined ? (
		<AgentStreamProvider value={props.streamSource}>{content}</AgentStreamProvider>
	) : (
		content
	);
}

interface NodeProps {
	node: GroupTree;
	path: TreePath;
	view: WorkspaceViewProps;
	groupElements: Map<string, HTMLElement>;
	onMenu: (menu: Menu) => void;
	style: CSSProperties;
}

function SplitNode({ node, path, view, groupElements, onMenu, style }: NodeProps) {
	const [live, setLive] = useState<number>();
	if (node.type === "leaf") {
		const group = view.ws.groups[node.groupId];
		return group ? <GroupPanel group={group} view={view} groupElements={groupElements} onMenu={onMenu} style={style} /> : null;
	}
	const ratio = live ?? node.ratio;
	const row = node.direction === "row";
	return (
		<div className={cx("flex min-h-0 min-w-0", row ? "flex-row" : "flex-col")} style={style} data-group-split={path.join("/")} data-direction={node.direction}>
			<SplitNode node={node.first} path={[...path, "first"]} view={view} groupElements={groupElements} onMenu={onMenu} style={{ flex: `${ratio} 1 0%` }} />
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
			<SplitNode node={node.second} path={[...path, "second"]} view={view} groupElements={groupElements} onMenu={onMenu} style={{ flex: `${1 - ratio} 1 0%` }} />
		</div>
	);
}

/** A 5 px gap between two groups: drag it (the layout follows live; the ratio commits on release), or arrow keys. */
function GroupDivider({ row, ratio, onLive, onCommit }: { row: boolean; ratio: number; onLive: (ratio: number | undefined) => void; onCommit: (ratio: number) => void }) {
	const drag = useRef<{ pointerId: number; total: number; origin: number; start: number; last: number; frame: number | null } | null>(null);

	const down = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		const element = event.currentTarget;
		const parent = element.parentElement;
		if (!parent) return;
		event.preventDefault();
		const box = parent.getBoundingClientRect();
		const total = (row ? box.width : box.height) - element.getBoundingClientRect()[row ? "width" : "height"];
		if (total <= 0) return;
		element.setPointerCapture?.(event.pointerId);
		drag.current = { pointerId: event.pointerId, total, origin: row ? event.clientX : event.clientY, start: ratio, last: ratio, frame: null };
	};
	const move = (event: ReactPointerEvent<HTMLDivElement>) => {
		const state = drag.current;
		if (!state || event.pointerId !== state.pointerId) return;
		state.last = clampRatio(state.start + ((row ? event.clientX : event.clientY) - state.origin) / state.total);
		if (state.frame === null)
			state.frame = requestAnimationFrame(() => {
				state.frame = null;
				onLive(state.last);
			});
	};
	const up = (event: ReactPointerEvent<HTMLDivElement>) => {
		const state = drag.current;
		if (!state || event.pointerId !== state.pointerId) return;
		drag.current = null;
		if (state.frame !== null) cancelAnimationFrame(state.frame);
		onCommit(state.last);
	};
	const cancel = () => {
		const state = drag.current;
		drag.current = null;
		if (state?.frame) cancelAnimationFrame(state.frame);
		if (state) onCommit(state.start);
	};
	const key = (event: KeyboardEvent<HTMLDivElement>) => {
		const step = event.shiftKey ? 0.2 : 0.05;
		const less = row ? "ArrowLeft" : "ArrowUp";
		const more = row ? "ArrowRight" : "ArrowDown";
		let next: number | undefined;
		if (event.key === less) next = ratio - step;
		else if (event.key === more) next = ratio + step;
		else if (event.key === "Home") next = 0;
		else if (event.key === "End") next = 1;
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
			onPointerUp={up}
			onPointerCancel={cancel}
			onLostPointerCapture={(event) => {
				if (drag.current?.pointerId === event.pointerId) up(event);
			}}
			onDoubleClick={() => onCommit(0.5)}
			onKeyDown={key}
			className={cx(
				"relative shrink-0 touch-none bg-line outline-none hover:bg-line-strong focus-visible:bg-accent",
				row ? "w-[5px] cursor-col-resize" : "h-[5px] cursor-row-resize",
			)}
			data-group-divider=""
		/>
	);
}

function GroupPanel({ group, view, groupElements, onMenu, style }: { group: Group; view: WorkspaceViewProps; groupElements: Map<string, HTMLElement>; onMenu: (menu: Menu) => void; style: CSSProperties }) {
	const { ws, actions } = view;
	const active = activeTab(ws, group.id);
	const focused = ws.activeGroupId === group.id;
	const multi = Object.keys(ws.groups).length > 1;
	const hideTabStrip =
		!multi &&
		((view.majorMode === "agent" && (!active || active.kind === "agent" || active.kind === "draft")) ||
			view.majorMode === "code" ||
			view.majorMode === "browser" ||
			view.majorMode === "desktop");
	const codePlaceholder =
		view.majorMode === "code" && !multi && (!active || active.kind === "agent" || active.kind === "draft");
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
			onPointerDownCapture={() => {
				if (!focused) actions.focusGroup(group.id);
			}}
			onFocusCapture={() => {
				if (!focused) actions.focusGroup(group.id);
			}}
			data-group-id={group.id}
			data-group-focused={focused ? "" : undefined}
		>
			{!hideTabStrip && <TabStrip group={group} view={view} focused={focused && multi} onMenu={onMenu} />}
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-group-body={group.id}>
				{codePlaceholder ? (
					<EmptyCodeCanvas onQuickOpen={view.onQuickOpen} />
				) : active ? (
					<TabBody tab={active} view={view} />
				) : (
					<EmptyGroup onNew={() => actions.newTerminal(group.id)} />
				)}
			</div>
		</div>
	);
}

function EmptyCodeCanvas({ onQuickOpen }: { onQuickOpen?: () => void }) {
	return (
		<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[13px] text-muted" data-code-empty="">
			<KubaiCodeEmptyHero size={46} />
			<p className="max-w-[320px] leading-[1.5]">Select a file or changed diff from the sidebar to inspect or edit.</p>
			{onQuickOpen && (
				<button type="button" className={cx(BUTTON.secondary, "h-7")} onClick={onQuickOpen}>
					Open file
				</button>
			)}
		</div>
	);
}

function EmptyGroup({ onNew }: { onNew: () => void }) {
	return (
		<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[13px] text-muted" data-group-empty="">
			<KubaiWorkspaceEmptyHero size={48} />
			<p className="max-w-[340px] leading-[1.5]">Nothing open here. Open a file from the explorer, or start a terminal.</p>
			<button type="button" className={cx(BUTTON.secondary, "h-7")} onClick={onNew}>
				<Icon name="plus" size={13} />
				New terminal
			</button>
		</div>
	);
}

/** Tolerant optional HUD fields that light up automatically once `telemetry-proto` merges into `@pika/protocol`. */
type TolerantHudCarrier = {
	telemetry?: AgentTelemetrySnapshot;
	serviceTier?: unknown;
};

function ThreadTabShellBody({
	tab,
	view,
}: {
	tab: AgentTab | DraftTab;
	view: WorkspaceViewProps;
}) {
	const isDraft = tab.kind === "draft";
	const agentId = !isDraft ? tab.agentId : undefined;
	const agent = agentId ? view.agents?.get(agentId) : undefined;
	const thread = agentId ? view.agentThreads?.get(agentId) : undefined;
	const mountKey = tab.mountKey ?? tab.id;
	const agentCarrier = agent as (AgentInfo & TolerantHudCarrier) | undefined;
	const threadCarrier = thread as (AgentThreadState & TolerantHudCarrier) | undefined;

	const telemetry = !isDraft ? (threadCarrier?.telemetry ?? agentCarrier?.telemetry) : undefined;
	const serviceTier = !isDraft
		? isServiceTier(threadCarrier?.serviceTier)
			? threadCarrier.serviceTier
			: isServiceTier(agentCarrier?.serviceTier)
				? agentCarrier.serviceTier
				: undefined
		: undefined;
	const chatrooms = view.chatrooms ?? telemetry?.chatrooms;
	const mutationMeta = agentId ? view.agentMutationMeta?.get(agentId) : undefined;
	const availableCommands = useMemo(
		() =>
			isDraft
				? resolveSlashCommands("agent", undefined, view.learnedCommands)
				: resolveSlashCommands("agent", thread?.availableCommands ?? thread?.lastKnownCommands, view.learnedCommands),
		[isDraft, thread?.availableCommands, thread?.lastKnownCommands, view.learnedCommands],
	);

	const handleChangeServiceTier = useCallback(
		(tier: ServiceTier) => {
			if (!agentId || isSpeculativeAgentId(agentId)) return;
			if (view.onChangeServiceTier) {
				try {
					void Promise.resolve(view.onChangeServiceTier(agentId, tier)).catch((err) => {
						view.agentActions?.onError?.(err);
					});
				} catch (err) {
					view.agentActions?.onError?.(err);
				}
				return;
			}
			// Tolerant best-effort RPC on newer nodes; silently degrades on older nodes that return `unsupported`.
			const ch = view.channel as
				| { state?: { kind?: string }; request?: (type: string, body: Record<string, unknown>) => Promise<unknown> }
				| undefined;
			if (ch?.state?.kind === "ready" && typeof ch.request === "function") {
				try {
					void Promise.resolve(ch.request("agent.set_service_tier", { agentId, serviceTier: tier })).catch(() => {
						// Graceful degradation for older pika-node builds without `agent.set_service_tier`.
					});
				} catch {
					// Ignore synchronous channel errors on older builds.
				}
			}
		},
		[agentId, view.agentActions, view.channel, view.onChangeServiceTier],
	);

	const hudContextValue = useMemo(
		() => ({
			...(telemetry ? { telemetry } : {}),
			...(serviceTier ? { serviceTier } : {}),
			onChangeServiceTier: handleChangeServiceTier,
			...(chatrooms ? { chatrooms } : {}),
			...(view.onSelectChatroom ? { onSelectChatroom: view.onSelectChatroom } : {}),
		}),
		[chatrooms, handleChangeServiceTier, serviceTier, telemetry, view.onSelectChatroom],
	);

	return (
		<div className="flex min-h-0 min-w-0 flex-1" data-tab-body={tab.id}>
			<HudTelemetryContext.Provider value={hudContextValue}>
				<ThreadTabShell
					mode={isDraft ? "draft" : "agent"}
					mountKey={mountKey}
					node={view.node}
					nodeName={view.nodeName}
					home={view.home}
					connected={Boolean(view.agentConnected)}
					clientRole={view.clientRole}
					providers={view.modelProviders}
					files={view.files}
					checkouts={view.checkouts ?? []}
					activeWorktreePath={(isDraft ? tab.initialCwd : undefined) ?? view.activeWorktreePath}
					{...(view.listFolders ? { listFolders: view.listFolders } : {})}
					{...(view.onPickNative ? { onPickNative: view.onPickNative } : {})}
					onOpenSpawnDialog={view.onOpenSpawnDialog}
					onSubmitDraft={(params) => (view.onSubmitDraft ? view.onSubmitDraft(tab.id, params) : Promise.resolve())}
					agent={agent}
					thread={thread}
					changedFiles={view.highlightsOpen ? undefined : view.changedFiles}
					changedFileItems={view.changedFileItems}
					onSelectChangedFile={view.onSelectChangedFile}
					highlightsOpen={view.highlightsOpen}
					onOpenHighlights={view.onOpenHighlights}
					onCloseHighlights={view.onCloseHighlights}
					onReviewChanges={view.onReviewChanges}
					onConnectProvider={view.onConnectProvider}
					{...(telemetry !== undefined ? { telemetry } : {})}
					{...(serviceTier !== undefined ? { serviceTier } : {})}
					onChangeServiceTier={handleChangeServiceTier}
					{...(chatrooms !== undefined ? { chatrooms } : {})}
					{...(view.onSelectChatroom ? { onSelectChatroom: view.onSelectChatroom } : {})}
					availableCommands={availableCommands}
					learnedCommands={view.learnedCommands}
					{...(mutationMeta ? { mutationMeta } : {})}
					storeOwnedOptimistic={Boolean(view.storeOwnedOptimistic)}
					onAttach={(id) => view.agentActions?.attach(id)}
					onDetach={(id) => view.agentActions?.detach(id)}
					{...(view.agentActions?.loadMore ? { onLoadMore: view.agentActions.loadMore } : {})}
					{...(view.agentActions?.readEntry ? { onReadEntry: view.agentActions.readEntry } : {})}
					onCommand={(id, cmd) => view.agentActions?.command(id, cmd) ?? Promise.resolve()}
					{...(view.agentActions?.prewarm ? { onPrewarm: view.agentActions.prewarm } : {})}
					supportsAtomicConfig={Boolean(view.supportsAtomicConfig)}
					onRespond={(id, reqId, resp) => view.agentActions?.respond(id, reqId, resp) ?? Promise.resolve()}
					onStop={(id, signal) => view.agentActions?.stop(id, signal) ?? Promise.resolve()}
					{...(view.agentActions?.stopTask ? { onStopTask: view.agentActions.stopTask } : {})}
					{...(view.agentActions?.archive ? { onArchive: view.agentActions.archive } : {})}
					{...(view.agentActions?.deleteSession ? { onDelete: view.agentActions.deleteSession } : {})}
					{...(view.agentActions?.openBrowser ? { onOpenBrowser: view.agentActions.openBrowser } : {})}
					{...(view.agentActions?.openShell ? { onOpenShell: view.agentActions.openShell } : {})}
					{...(view.streamSource !== undefined ? { streamSource: view.streamSource } : {})}
					hideHeader
				/>
			</HudTelemetryContext.Provider>
		</div>
	);
}

function TabBody({ tab, view }: { tab: WorkspaceTab; view: WorkspaceViewProps }) {
	const api = useContext(ApiContext);
	const { actions, terminals } = view;
	if (tab.kind === "terminal") {
		return (
			<div className="flex min-h-0 min-w-0 flex-1" data-tab-body={tab.id}>
				<TerminalSplitView
					tree={tab.panes}
					focused={tab.focused}
					onChange={(tree) => actions.setPanes(tab.id, tree)}
					onFocus={(terminalId) => actions.focusPane(tab.id, terminalId)}
					onSplit={(direction) => actions.splitPane(tab.id, direction)}
					onClose={(terminalId) => actions.closePane(tab.id, terminalId)}
					label={(terminalId) => {
						const terminal = terminals.get(terminalId);
						return terminal ? paneLabel(terminal) : "Shell";
					}}
				/>
			</div>
		);
	}
	if (tab.kind === "agent" || tab.kind === "draft") {
		return <ThreadTabShellBody key={tab.mountKey ?? tab.id} tab={tab} view={view} />;
	}
	if (tab.kind === "browser") {
		const agent = view.agents?.get(tab.agentId);
		return (
			<div className="flex min-h-0 min-w-0 flex-1" data-tab-body={tab.id}>
				<BrowserTab
					key={tab.id}
					node={view.node}
					nodeName={view.nodeName}
					agentId={tab.agentId}
					channel={view.channel}
					agentRunning={agent?.runState === "running"}
				/>
			</div>
		);
	}
	if (tab.kind === "desktop") {
		return (
			<div className="flex min-h-0 min-w-0 flex-1" data-tab-body={tab.id}>
				<DesktopTab
					key={tab.id}
					node={tab.nodeId}
					nodeName={view.nodeName}
					channel={view.channel}
					clientRole={view.clientRole}
					displayId={tab.displayId}
					mintIceServers={() => (api ? api.mintIceServers() : Promise.resolve({ iceServers: [], ttl: 0, provider: "none" }))}
				/>
			</div>
		);
	}
	const editorTab = view.editorSnapshot.tabs.find((item) => item.key === tab.id);
	if (!editorTab) return <div className="flex flex-1 items-center justify-center text-[13px] text-muted">Opening {sanitize(baseName(tab.path))}…</div>;
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col" data-tab-body={tab.id}>
			<EditorTabBody
				node={view.node}
				nodeName={view.nodeName}
				home={view.home}
				store={view.editors}
				tab={editorTab}
				keys={view.editorKeys}
				theme={view.theme}
				diffInline={view.diffInline}
				onDiffInline={view.onDiffInline}
				onEdit={() => actions.promote(tab.id)}
				{...(view.onEditorSelectionChange ? { onSelectionChange: view.onEditorSelectionChange } : {})}
				{...(view.onAddReviewComment ? { onAddReviewComment: view.onAddReviewComment } : {})}
				{...(view.onRefreshChanges ? { onRefreshChanges: view.onRefreshChanges } : {})}
			/>
		</div>
	);
}

function TabStrip({ group, view, focused, onMenu }: { group: Group; view: WorkspaceViewProps; focused: boolean; onMenu: (menu: Menu) => void }) {
	const { ws, actions } = view;
	const strip = useRef<HTMLDivElement>(null);
	const active = activeTab(ws, group.id);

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

	const multi = Object.keys(ws.groups).length > 1;
	return (
		<div
			ref={strip}
			className={cx("flex shrink-0 items-stretch border-b border-line bg-[var(--ws-shell,var(--color-sidebar))]", focused && "shadow-[inset_0_1.5px_0_var(--color-ink)]")}
			style={{ height: TAB_STRIP_HEIGHT }}
			data-tab-strip={group.id}
		>
			<div className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:thin]" role="tablist" aria-label="Tabs">
				{group.tabOrder.map((id) => {
					const tab = ws.tabs[id];
					return tab ? <TabItem key={id} tab={tab} active={group.activeTabId === id} view={view} onKeyDown={keyDown} onMenu={onMenu} /> : null;
				})}
			</div>
			{active?.kind === "terminal" && <TerminalActions tab={active} view={view} />}
			{active?.kind === "agent" && !isSpeculativeAgentId(active.agentId) && (view.majorMode === undefined || multi) && (
				<AgentActions tab={active} view={view} />
			)}
			{/* An empty group says the same in its body, with a labelled button: one offer, not two. */}
			{group.tabOrder.length > 0 && (
				<button
					type="button"
					className="flex w-8 shrink-0 items-center justify-center text-muted hover:bg-hover hover:text-ink"
					aria-label="New terminal here"
					{...tip("New terminal here")}
					onClick={() => actions.newTerminal(group.id)}
					data-group-new-terminal={group.id}
				>
					<Icon name="plus" size={13} />
				</button>
			)}
		</div>
	);
}

/** The active terminal tab's actions, at the strip's right end before the group's "+"; they act on its focused pane. */
function TerminalActions({ tab, view }: { tab: TerminalTab; view: WorkspaceViewProps }) {
	const terminal = view.terminals.get(tab.focused);
	const run = (command: TerminalCommand) => view.slots.command(tab.focused, command);
	return (
		<div className="flex shrink-0 items-stretch" role="group" aria-label="Terminal actions" data-terminal-actions={tab.id}>
			<StripButton label="Find" action="find" glyph="search" onClick={() => run("find")} id="find" />
			{terminal && !terminal.exited && <StripButton label="Upload files" glyph="upload" onClick={() => run("upload")} id="upload" />}
			<StripButton label="Split right" action="split.right" glyph="split-right" onClick={() => view.actions.splitPane(tab.id, "row")} id="split-right" />
			<StripButton label="Split down" action="split.down" glyph="split-down" onClick={() => view.actions.splitPane(tab.id, "column")} id="split-down" />
			<span className="my-2.5 w-px bg-line" aria-hidden="true" />
		</div>
	);
}

const STRIP_ICON_BUTTON =
	"flex w-7 shrink-0 items-center justify-center text-muted outline-none hover:bg-hover hover:text-ink focus-visible:shadow-[inset_0_0_0_2px_var(--color-accent)] disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted";

/** The active agent tab's actions, at the strip's right end before the group's "+"; mirrors TerminalActions so agent tabs never add a third bar. */
function AgentActions({ tab, view }: { tab: AgentTab; view: WorkspaceViewProps }) {
	if (isSpeculativeAgentId(tab.agentId)) return null;
	const agent = view.agents?.get(tab.agentId);
	if (!agent) return null;
	const thread = view.agentThreads?.get(tab.agentId);
	const runState = thread?.runState ?? agent.runState;
	const running = runState === "running" || runState === "waiting_approval" || runState === "queued";
	const connected = Boolean(view.agentConnected);
	const agentActions = view.agentActions;
	return (
		<div className="flex shrink-0 items-stretch" role="group" aria-label="Agent actions" data-agent-actions={tab.id}>
			{agentActions?.openBrowser && (
				<button
					type="button"
					disabled={!connected}
					className={STRIP_ICON_BUTTON}
					aria-label="Open BrowserTab"
					{...tip("Open BrowserTab")}
					onClick={() => agentActions.openBrowser?.(agent.agentId)}
					data-open-browser-tab=""
				>
					<Icon name="globe" size={14} />
				</button>
			)}
			{agentActions?.openShell && (
				<button
					type="button"
					disabled={!connected}
					className={STRIP_ICON_BUTTON}
					aria-label="Open auxiliary ShellTab"
					{...tip("Open auxiliary ShellTab")}
					onClick={() => agentActions.openShell?.()}
					data-open-shell-tab=""
				>
					<Icon name="terminal" size={14} />
				</button>
			)}
			<AgentOverflowMenu
				agent={agent}
				home={view.home}
				connected={connected}
				running={running}
				compacting={Boolean(
					view.agentThreads?.get(tab.agentId)?.compacting ||
						view.agentMutationMeta?.get(tab.agentId)?.compactingSince,
				)}
				onCommand={(id, cmd) => agentActions?.command(id, cmd) ?? Promise.resolve()}
				onStop={(id, signal) => agentActions?.stop(id, signal) ?? Promise.resolve()}
				{...(agentActions?.archive ? { onArchive: agentActions.archive } : {})}
				{...(agentActions?.deleteSession ? { onDelete: agentActions.deleteSession } : {})}
				{...(agentActions?.onError ? { onError: agentActions.onError } : {})}
				triggerClassName={STRIP_ICON_BUTTON}
			/>
			<span className="my-2.5 w-px bg-line" aria-hidden="true" />
		</div>
	);
}

function StripButton({ label, action, glyph, onClick, id }: { label: string; action?: ActionId; glyph: MenuGlyph; onClick: () => void; id: string }) {
	return (
		<button
			type="button"
			className="flex w-7 shrink-0 items-center justify-center text-muted hover:bg-hover hover:text-ink"
			aria-label={label}
			{...tip(label, action)}
			// The terminal keeps focus, as a click on a toolbar button in a desktop terminal leaves it there.
			onMouseDown={(event) => event.preventDefault()}
			onClick={onClick}
			data-terminal-action={id}
		>
			<MenuIcon glyph={glyph} />
		</button>
	);
}

function TabItem({
	tab,
	active,
	view,
	onKeyDown,
	onMenu,
}: {
	tab: WorkspaceTab;
	active: boolean;
	view: WorkspaceViewProps;
	onKeyDown: (event: KeyboardEvent<HTMLDivElement>, tabId: string) => void;
	onMenu: (menu: Menu) => void;
}) {
	const { actions } = view;
	const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: tab.id });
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
	// dnd-kit's own button role and description do not apply: this is a tab, and dragging it is a pointer gesture.
	const { role: _role, "aria-roledescription": _description, tabIndex: _tabIndex, ...dragAttributes } = attributes;

	return (
		<div
			ref={setNodeRef}
			className={cx(
				"group relative flex max-w-[220px] shrink-0 items-center border-r border-line text-[12.5px]",
				active ? "bg-[var(--ws-inset,var(--color-page))] font-medium text-ink" : "text-muted hover:bg-[var(--ws-hover,var(--color-hover))] hover:text-ink",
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
			<button
				type="button"
				role="tab"
				aria-selected={active}
				tabIndex={active ? 0 : -1}
				className="flex h-full min-w-0 items-center gap-1.5 pr-1 pl-2.5 outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--color-accent)]"
				{...tip(title)}
				onClick={() => actions.activate(tab.id)}
				onDoubleClick={() => preview && actions.promote(tab.id)}
				{...dragAttributes}
				{...listeners}
			>
				{tab.pinned && <PinGlyph />}
				{mark ? (
					<StatusGlyph mark={mark} />
				) : tab.kind === "draft" ? (
					<Icon name="sparkle" size={12} className="shrink-0" />
				) : tab.kind === "diff" ? (
					<Icon name="branch" size={12} className="shrink-0" />
				) : tab.kind === "browser" ? (
					<Icon name="globe" size={12} className="shrink-0" />
				) : tab.kind === "desktop" ? (
					<Icon name="device" size={12} className="shrink-0" />
				) : (
					<Icon name="file" size={12} className="shrink-0" />
				)}
				<span className={cx("min-w-0 truncate", preview && "italic")}>{name}</span>
				{detail && <span className="shrink-0 text-[11px] text-muted">{detail}</span>}
			</button>
			<button
				type="button"
				tabIndex={-1}
				className="mr-1 flex size-5 shrink-0 items-center justify-center rounded-sm hover:bg-hover"
				aria-label={dirty ? `Close ${name} (unsaved)` : `Close ${name}`}
				{...tip(dirty ? "Close (unsaved)" : "Close", "tab.close")}
				onClick={() => actions.close(tab.id)}
				data-tab-close={tab.id}
			>
				{dirty ? (
					<>
						<span className="size-2 rounded-full bg-ink group-hover:hidden" aria-hidden="true" data-dirty-marker="" />
						<Icon name="close" size={11} className="hidden group-hover:block" />
					</>
				) : (
					<Icon name="close" size={11} className={cx(!active && "opacity-0 group-hover:opacity-100")} />
				)}
			</button>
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

/** What a terminal tab's menu needs of its focused pane's terminal. */
export interface TerminalMenu {
	exited: boolean;
	/** The terminal offers "Fit here" (another window owns its size and this one fits another): the menu offers Fit Here. */
	offersFit?: boolean;
	run: (command: TerminalCommand) => void;
}

/** The terminal a terminal tab's menu acts on (its focused pane), when the node has told the page of it. */
function terminalMenuOf(tab: TerminalTab, view: WorkspaceViewProps): TerminalMenu | undefined {
	const terminal = view.terminals.get(tab.focused);
	if (!terminal) return undefined;
	const exited = terminal.exited !== undefined;
	return { exited, offersFit: !exited && view.slots.offersFit(tab.focused), run: (command) => void view.slots.command(tab.focused, command) };
}

const withShortcut = (action: ActionId): { shortcut?: string } => {
	const keys = actionShortcut(action);
	return keys ? { shortcut: keys } : {};
};

/**
 * A tab's context menu entries (Workspace's shared menu): for a terminal tab first its terminal's actions (Find, Upload
 * Files, Fit Here while another window owns the size, Split Terminal Right and Down); then the splits, Pin, Copy Path for a file, Close, Close Others; last, for a
 * terminal, Kill Terminal (Remove Terminal once it exited). A group's only tab has no splits to move into, and a tab
 * with no unpinned neighbours no others to close: both are left out rather than shown disabled.
 */
export function tabMenuItems(ws: Workspace, tabId: string, actions: WorkspaceActions, terminal?: TerminalMenu): MenuEntry[] {
	const tab = ws.tabs[tabId]!;
	const group = groupOf(ws, tab.id)!;
	const alone = group.tabOrder.length === 1;
	const others = group.tabOrder.some((id) => id !== tab.id && !ws.tabs[id]?.pinned);
	const closeKeys = actionShortcut("tab.close");
	const own: MenuEntry[] = terminal
		? [
				{ id: "find", label: "Find", icon: "search", run: () => terminal.run("find"), ...withShortcut("find") },
				...(terminal.exited ? [] : [{ id: "upload", label: "Upload Files…", icon: "upload" as const, run: () => terminal.run("upload") }]),
				...(terminal.offersFit ? [{ id: "fit", label: "Fit Here", run: () => terminal.run("fit") }] : []),
				{ id: "split-pane-right", label: "Split Terminal Right", icon: "split-right", run: () => actions.splitPane(tab.id, "row"), ...withShortcut("split.right") },
				{ id: "split-pane-down", label: "Split Terminal Down", icon: "split-down", run: () => actions.splitPane(tab.id, "column"), ...withShortcut("split.down") },
				"separator",
			]
		: [];
	const kill: MenuEntry[] = terminal
		? ["separator", terminal.exited ? { id: "kill", label: "Remove Terminal…", icon: "trash", danger: true, run: () => terminal.run("kill") } : { id: "kill", label: "Kill Terminal…", icon: "kill", danger: true, run: () => terminal.run("kill") }]
		: [];
	return [
		...own,
		...(alone
			? []
			: [
					...SPLITS.map(([side, label]): MenuEntry => ({ id: `split-${side}`, label, icon: side === "left" || side === "right" ? "split-right" : "split-down", run: () => actions.split(tab.id, group.id, side) })),
					"separator" as const,
				]),
		{id: "pin", label: tab.pinned ? "Unpin" : "Pin", icon: "pin", run: () => actions.setPinned(tab.id, !tab.pinned) },
		...((tab.kind === "file" || tab.kind === "diff") ? [{ id: "copy-path", label: "Copy Path", icon: "copy" as const, run: () => void copyText(tab.path) }] : []),
		"separator",
		{ id: "close", label: "Close", icon: "close", run: () => actions.close(tab.id), ...(closeKeys ? { shortcut: closeKeys } : {}) },
		...(others ? [{ id: "close-others", label: "Close Others", run: () => actions.closeOthers(tab.id) }] : []),
		...kill,
	];
}
