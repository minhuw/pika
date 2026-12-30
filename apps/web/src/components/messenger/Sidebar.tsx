import { Hash, MessageSquarePlus, Plus, Search } from "lucide-react";
import { type MutableRefObject, type ReactNode, useEffect, useRef, useState } from "react";
import { formatDateTime } from "../../lib/format";
import type { LogicalProject } from "../../lib/types";
import { tip } from "../../nodes/chrome/Tooltips";
import type { PageCommands } from "../../nodes/keys";
import { shortAgo } from "../../nodes/workspace/inbox";
import { SidebarSearch } from "../../nodes/workspace/SidebarSearch";
import { SidebarHeader, ThreadDraft } from "../../nodes/workspace/sidebarShared";
import { uiIcon } from "../icons";
import { cx } from "../ui";
import { formatError, isProjectRoomVisible, projectDisplayName, roomKindOf, roomLogicalProjectId, STATE_WORD } from "./helpers";
import { RepBadge, SessionName, StateDot } from "./primitives";
import type { DmThread, RoomThread, ThreadItem, ThreadSelection } from "./types";

function ThreadRow({
	item,
	selected,
	now,
	projectsById,
	onSelect,
}: {
	item: ThreadItem;
	selected: boolean;
	now: number;
	projectsById?: ReadonlyMap<string, LogicalProject>;
	onSelect: () => void;
}) {
	if (item.kind === "room") {
		const total = item.room.members.length;
		const onlineCount = item.room.members.filter((m) => m.online || m.state !== "offline").length;
		const anyBusy = item.room.members.some((m) => m.state === "busy");
		const hasRep = Boolean(item.room.representative && item.room.members.some((m) => m.sessionId === item.room.representative));
		const hasPreview = Boolean(item.preview);
		const countMeta = total > 0 ? `${onlineCount}/${total}` : undefined;
		const logicalProjectId = roomLogicalProjectId(item.room);
		const logicalProject = logicalProjectId ? projectsById?.get(logicalProjectId) : undefined;
		const logicalProjectLabel = logicalProjectId
			? logicalProject
				? projectDisplayName(logicalProject)
				: logicalProjectId
			: null;
		return (
			<li>
				<button
					type="button"
					onClick={onSelect}
					data-imessage-thread={item.key}
					data-active={selected ? "true" : undefined}
					aria-current={selected ? "true" : undefined}
					className={cx(
						"group flex w-full flex-col gap-0.5 rounded-sm px-2 text-left transition-colors duration-[120ms] outline-none ws-nav-row focus-visible:outline-2 focus-visible:outline-blue-glyph max-sm:min-h-11 max-sm:justify-center",
						hasPreview ? "py-1.5" : "h-7 justify-center",
					)}
				>
					<span className="flex min-w-0 items-center gap-2">
						{anyBusy ? (
							<span className="flex size-3.5 shrink-0 items-center justify-center">
								<StateDot state="busy" />
							</span>
						) : (
							<Hash {...uiIcon(14)} className={cx("shrink-0", selected ? "text-ink" : "text-subtle group-hover:text-muted")} />
						)}
						<span className={cx("min-w-0 flex-1 truncate text-ui leading-[1.35]", selected ? "font-medium text-ink" : "text-ink/90")}>
							{item.room.name}
						</span>
						{logicalProjectId && logicalProjectLabel && (
							<span
								data-imessage-room-project-tag={logicalProjectId}
								title={`Project: ${logicalProjectLabel}`}
								className="max-w-[10ch] shrink-0 truncate rounded-xs bg-soft px-1.5 text-meta leading-none text-subtle"
							>
								{logicalProjectLabel}
							</span>
						)}
						{hasRep && <RepBadge />}
						<ThreadDraft threadKey={item.key} />
						{item.room.lastMessage && item.lastAt > 0 ? (
							<span className="tnum shrink-0 text-meta text-subtle" title={formatDateTime(new Date(item.lastAt).toISOString())}>
								{shortAgo(item.lastAt, now)}
							</span>
						) : (
							countMeta && <span className="tnum shrink-0 text-meta text-subtle">{countMeta}</span>
						)}
					</span>
					{hasPreview && (
						<span className="truncate pl-[22px] text-meta leading-[1.35] text-subtle">{item.preview}</span>
					)}
				</button>
			</li>
		);
	}

	const meta = [item.project !== "—" ? item.project : "", item.device].filter(Boolean).join(" · ");
	const secondary = item.preview || meta;
	return (
		<li>
			<button
				type="button"
				onClick={onSelect}
				data-imessage-thread={item.key}
				data-active={selected ? "true" : undefined}
				aria-current={selected ? "true" : undefined}
				className={cx(
					"group flex w-full flex-col gap-0.5 rounded-sm px-2 text-left transition-colors duration-[120ms] outline-none ws-nav-row focus-visible:outline-2 focus-visible:outline-blue-glyph max-sm:min-h-11 max-sm:justify-center",
					secondary ? "py-1.5" : "h-7 justify-center",
				)}
			>
				<span className="flex min-w-0 items-center gap-2">
					<span className="flex size-3.5 shrink-0 items-center justify-center">
						<StateDot state={item.state} />
					</span>
					<span
						className={cx(
							"min-w-0 flex-1 truncate text-ui leading-[1.35]",
							selected ? "font-medium text-ink" : "text-ink/90",
							!item.named && "mono",
						)}
					>
						<SessionName label={item.label} title={item.title} />
					</span>
					<ThreadDraft threadKey={item.key} />
					{item.lastAt > 0 && (
						<span className="tnum shrink-0 text-meta text-subtle" title={formatDateTime(new Date(item.lastAt).toISOString())}>
							{shortAgo(item.lastAt, now)}
						</span>
					)}
				</span>
				{secondary && (
					<span className="truncate pl-[22px] text-meta leading-[1.35] text-subtle">
						<span className="sr-only">{STATE_WORD[item.state]} · </span>
						{secondary}
					</span>
				)}
			</button>
		</li>
	);
}

function ThreadGroup({
	title,
	count,
	groupKind,
	children,
}: {
	title: string;
	count: number;
	groupKind?: "workspace" | "project" | "custom" | "direct" | "online";
	children: ReactNode;
}) {
	return (
		<section aria-label={title} data-room-group={groupKind} className="pt-2 first:pt-0">
			<div className="flex h-6 items-center justify-between gap-2 px-2">
				<span className="text-meta font-medium text-subtle">{title}</span>
				<span className="tnum text-meta text-subtle">{count}</span>
			</div>
			<ul className="space-y-0.5">{children}</ul>
		</section>
	);
}

export interface ChatroomsSidebarProps {
	/** When true, renders directly inside the recessed Workbench `<aside>` without its own fixed width or outer border. */
	embeddedInShell?: boolean;
	commands?: MutableRefObject<PageCommands>;
	hiddenOnMobile?: boolean;
	search: string;
	onSearchChange: (next: string) => void;
	restingCount: number;
	onlineSessionCount: number;
	roomMatches: readonly RoomThread[];
	dmMatches: readonly DmThread[];
	idleOnlineMatches: readonly DmThread[];
	projectsById?: ReadonlyMap<string, LogicalProject>;
	resolvedKey: string;
	now: number;
	roomsError: unknown;
	retryingRooms: boolean;
	onRetryRooms: () => void;
	onNewRoom: () => void;
	onMessageSession: () => void;
	onSelectThread: (next: ThreadSelection) => void;
}

export function Sidebar({
	embeddedInShell = false,
	commands,
	hiddenOnMobile = false,
	search,
	onSearchChange,
	restingCount,
	onlineSessionCount,
	roomMatches,
	dmMatches,
	idleOnlineMatches,
	projectsById,
	resolvedKey,
	now,
	roomsError,
	retryingRooms,
	onRetryRooms,
	onNewRoom,
	onMessageSession,
	onSelectThread,
}: ChatroomsSidebarProps) {
	const [searchOpen, setSearchOpen] = useState(false);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLElement>(null);

	const openSearch = () => {
		setSearchOpen(true);
		requestAnimationFrame(() => {
			searchInputRef.current?.focus();
			searchInputRef.current?.select();
		});
	};

	useEffect(() => {
		const bag = commands?.current;
		if (!bag) return;
		const handler = () => openSearch();
		bag["rail.filter"] = handler;
		bag["rail.find"] = handler;
		return () => {
			if (bag["rail.filter"] === handler) delete bag["rail.filter"];
			if (bag["rail.find"] === handler) delete bag["rail.find"];
		};
	}, [commands]);

	const selectedRoomName = resolvedKey.startsWith("room:") ? resolvedKey.slice("room:".length) : undefined;
	const visibleRoomMatches = roomMatches.filter((item) => isProjectRoomVisible(item.room, selectedRoomName));
	const workspaceRooms = visibleRoomMatches.filter((item) => roomKindOf(item.room) === "workspace");
	const projectRooms = visibleRoomMatches.filter((item) => roomKindOf(item.room) === "project");
	const customRooms = visibleRoomMatches.filter((item) => roomKindOf(item.room) === "custom");
	const hasCategorizedRooms = workspaceRooms.length > 0 || projectRooms.length > 0;

	const hasAnyResults = visibleRoomMatches.length > 0 || dmMatches.length > 0 || idleOnlineMatches.length > 0;
	const isSearching = Boolean(search.trim());

	const renderThreadRow = (item: ThreadItem) => (
		<ThreadRow
			key={item.key}
			item={item}
			now={now}
			projectsById={projectsById}
			selected={resolvedKey === item.key}
			onSelect={() =>
				onSelectThread(item.kind === "room" ? { kind: "room", room: item.room.name } : { kind: "dm", sessionId: item.sessionId })
			}
		/>
	);

	const renderRoomGroups = () => {
		if (visibleRoomMatches.length === 0) return null;
		if (!hasCategorizedRooms) {
			return (
				<ThreadGroup title="Rooms" count={customRooms.length} groupKind="custom">
					{customRooms.map(renderThreadRow)}
				</ThreadGroup>
			);
		}
		return (
			<>
				{workspaceRooms.length > 0 && (
					<ThreadGroup title="Workspace rooms" count={workspaceRooms.length} groupKind="workspace">
						{workspaceRooms.map(renderThreadRow)}
					</ThreadGroup>
				)}
				{projectRooms.length > 0 && (
					<ThreadGroup title="Project peer rooms" count={projectRooms.length} groupKind="project">
						{projectRooms.map(renderThreadRow)}
					</ThreadGroup>
				)}
				{customRooms.length > 0 && (
					<ThreadGroup title="Custom rooms" count={customRooms.length} groupKind="custom">
						{customRooms.map(renderThreadRow)}
					</ThreadGroup>
				)}
			</>
		);
	};

	const searchToggle = (
		<button
			type="button"
			onClick={() => {
				if (searchOpen && !search.trim()) {
					setSearchOpen(false);
				} else {
					openSearch();
				}
			}}
			aria-label="Filter rooms or sessions"
			aria-pressed={searchOpen || isSearching}
			data-imessage-search-toggle=""
			{...tip("Filter rooms or sessions")}
			className={cx(
				"flex size-7 shrink-0 items-center justify-center rounded-sm ws-ghost max-sm:size-11",
				(searchOpen || isSearching) && "bg-hover text-ink",
			)}
		>
			<Search {...uiIcon(14)} />
		</button>
	);

	const content = (
		<>
			{embeddedInShell ? (
				<SidebarHeader heading="Chatrooms" headerAttr="data-chatrooms-header" right={searchToggle} />
			) : (
				<div data-chatrooms-header="" className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line px-4">
					<h1 className="truncate text-ui font-semibold text-ink">Chatrooms</h1>
					{searchToggle}
				</div>
			)}

			<SidebarSearch
				inputRef={searchInputRef}
				open={searchOpen}
				value={search}
				onChange={onSearchChange}
				onClose={() => setSearchOpen(false)}
				onArrowDown={() => listRef.current?.querySelector<HTMLElement>("[data-imessage-thread]")?.focus()}
				placeholder="Filter rooms or sessions…"
				ariaLabel="Search conversations by agent, project, or room"
				inputAttrs={{ "data-imessage-search": "", "data-rail-filter": "" }}
			/>

			<div className="shrink-0 space-y-0.5 px-2 pb-2">
				<button
					type="button"
					onClick={onNewRoom}
					data-imessage-new-room=""
					className="group flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-ui font-medium text-ink transition-colors duration-[120ms] ws-nav-row max-sm:h-11"
				>
					<Plus {...uiIcon(14)} className="shrink-0 text-muted transition-colors duration-[120ms] group-hover:text-ink" />
					<span className="min-w-0 flex-1 truncate">New room</span>
				</button>
				<button
					type="button"
					onClick={onMessageSession}
					data-imessage-new-dm=""
					className="group flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-ui font-medium text-muted transition-colors duration-[120ms] hover:text-ink ws-nav-row max-sm:h-11"
				>
					<MessageSquarePlus {...uiIcon(14)} className="shrink-0 text-subtle transition-colors duration-[120ms] group-hover:text-ink" />
					<span className="min-w-0 flex-1 truncate">Message session</span>
					{onlineSessionCount > 0 && (
						<span className="tnum shrink-0 text-meta font-normal text-subtle">{onlineSessionCount}</span>
					)}
				</button>
			</div>

			{roomsError !== null && roomsError !== undefined && (
				<div
					role="alert"
					data-imessage-rooms-error=""
					className="mx-2 mb-2 flex items-start justify-between gap-2 rounded-sm bg-red-soft px-2.5 py-2 text-meta text-red"
				>
					<span className="min-w-0 flex-1">Couldn’t load rooms: {formatError(roomsError)}</span>
					<button
						type="button"
						disabled={retryingRooms}
						onClick={onRetryRooms}
						className="shrink-0 font-medium underline hover:no-underline disabled:opacity-45"
					>
						{retryingRooms ? "Retrying…" : "Retry"}
					</button>
				</div>
			)}

			<nav
				ref={listRef}
				aria-label="Conversations"
				className="min-h-0 flex-1 space-y-1 overflow-y-auto px-2 pb-3"
				data-imessage-threads=""
			>
				{!hasAnyResults ? (
					<div className="px-2 py-6 text-meta leading-[1.5] text-subtle" data-imessage-sidebar-empty="">
						{isSearching
							? `Nothing matches “${search.trim()}”.`
							: restingCount === 0
								? "No rooms or relay messages yet. Create a room or pick a session above to send a direct relay message."
								: "No matching conversations."}
					</div>
				) : (
					<>
						{renderRoomGroups()}
						{dmMatches.length > 0 && (
							<ThreadGroup title="Direct" count={dmMatches.length} groupKind="direct">
								{dmMatches.map(renderThreadRow)}
							</ThreadGroup>
						)}
						{idleOnlineMatches.length > 0 && (
							<ThreadGroup title="Online sessions" count={idleOnlineMatches.length} groupKind="online">
								{idleOnlineMatches.map(renderThreadRow)}
							</ThreadGroup>
						)}
					</>
				)}
			</nav>
		</>
	);

	if (embeddedInShell) {
		return (
			<div aria-label="Thread directory" data-chatrooms-sidebar="" className="flex min-h-0 flex-1 flex-col select-none">
				{content}
			</div>
		);
	}

	return (
		<aside
			aria-label="Thread directory"
			data-chatrooms-sidebar=""
			className={cx(
				"flex min-h-0 w-full flex-col border-line bg-sidebar select-none md:w-[272px] md:shrink-0 md:border-r",
				hiddenOnMobile && "max-md:hidden",
			)}
		>
			{content}
		</aside>
	);
}
