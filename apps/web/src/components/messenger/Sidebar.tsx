import { Hash, Plus, Search } from "lucide-react";
import { type MutableRefObject, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { LogicalProject, RelayRoom } from "../../lib/types";
import { tip } from "../../nodes/chrome/Tooltips";
import type { PageCommands } from "../../nodes/keys";
import { threadPlace, useHasDraft } from "../../nodes/message-drafts";
import { shortAgo } from "../../nodes/workspace/inbox";
import { SidebarSearch } from "../../nodes/workspace/SidebarSearch";
import { SidebarHeader } from "../../nodes/workspace/sidebarShared";
import { uiIcon } from "../icons";
import { cn } from "../ui";
import { Button, IconButton } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { formatError, isProjectRoomVisible, projectDisplayName, roomLogicalProjectId, STATE_WORD } from "./helpers";
import { agentFace, type LiveAgents } from "./memberFace";
import { FaceMark } from "./primitives";
import type { DmThread, RoomThread, ThreadItem, ThreadSelection } from "./types";

/** A preview is a whole message, and a tooltip shows all it is given. */
const PREVIEW_CHARS = 140;

function clip(line: string): string {
	return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, "")}…` : line;
}

/** Everything the row leaves out, a fact per line. */
function threadFacts(item: ThreadItem, projectsById?: ReadonlyMap<string, LogicalProject>): string {
	if (item.kind === "room") {
		const projectId = roomLogicalProjectId(item.room);
		const project = projectId ? projectsById?.get(projectId) : undefined;
		return [`#${item.room.name}`, project ? projectDisplayName(project) : projectId, clip(item.preview)].filter(Boolean).join("\n");
	}
	const where = [item.project !== "—" ? item.project : "", item.device].filter(Boolean).join(" · ");
	return [item.label, item.title, where, clip(item.preview)].filter(Boolean).join("\n");
}

function ThreadRow({
	item,
	selected,
	unread,
	now,
	face,
	facts,
	embeddedInShell,
	onSelect,
}: {
	item: ThreadItem;
	selected: boolean;
	unread: boolean;
	now: number;
	face: ReactNode;
	facts: string;
	embeddedInShell: boolean;
	onSelect: () => void;
}) {
	const place = threadPlace(item.key);
	const hasDraft = useHasDraft(place.node, place.conversation);
	const spokeAt = item.kind === "room" && !item.room.lastMessage ? 0 : item.lastAt;
	return (
		<li>
			<Pressable
				variant="row"
				onClick={onSelect}
				data-imessage-thread={item.key}
				data-active={selected ? "true" : undefined}
				data-unread={unread ? "" : undefined}
				aria-current={selected ? "true" : undefined}
				{...(embeddedInShell ? tip(facts) : { title: facts })}
				className="flex h-7 gap-1 rounded-sm px-1 text-muted ws-nav-row before:hidden hover:bg-hover hover:text-ink data-active:bg-nav-active data-active:text-ink max-sm:h-11"
			>
				<span className="flex size-6 shrink-0 items-center justify-center">{face}</span>
				<span
					className={cn(
						"min-w-0 flex-1 truncate text-ui",
						unread ? "font-semibold text-ink" : selected ? "font-medium text-ink" : "text-ink/85",
						item.kind === "dm" && !item.named && "mono",
					)}
				>
					{item.kind === "room" ? item.room.name : item.label}
				</span>
				{item.kind === "dm" && <span className="sr-only">{STATE_WORD[item.state]}</span>}
				{unread && <span className="sr-only">Unread</span>}
				{(hasDraft || spokeAt > 0) && (
					<span className="hidden shrink-0 pr-1 text-meta text-subtle tnum @min-[208px]/sidebar:inline-block">
						{hasDraft ? <span data-agent-draft="">Draft</span> : shortAgo(spokeAt, now)}
					</span>
				)}
			</Pressable>
		</li>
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
	roomMatches: readonly RoomThread[];
	dmMatches: readonly DmThread[];
	/** Online agents without a conversation yet; only while searching. */
	idleOnlineMatches: readonly DmThread[];
	projectsById?: ReadonlyMap<string, LogicalProject>;
	live: LiveAgents;
	isUnread: (room: RelayRoom) => boolean;
	resolvedKey: string;
	now: number;
	roomsError: unknown;
	retryingRooms: boolean;
	onRetryRooms: () => void;
	onNewRoom: () => void;
	onMessageAgent: () => void;
	onSelectThread: (next: ThreadSelection) => void;
}

export function Sidebar({
	embeddedInShell = false,
	commands,
	hiddenOnMobile = false,
	search,
	onSearchChange,
	restingCount,
	roomMatches,
	dmMatches,
	idleOnlineMatches,
	projectsById,
	live,
	isUnread,
	resolvedKey,
	now,
	roomsError,
	retryingRooms,
	onRetryRooms,
	onNewRoom,
	onMessageAgent,
	onSelectThread,
}: ChatroomsSidebarProps) {
	const [searchOpen, setSearchOpen] = useState(false);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLElement>(null);

	const openSearch = useCallback(() => {
		setSearchOpen(true);
		requestAnimationFrame(() => {
			searchInputRef.current?.focus();
			searchInputRef.current?.select();
		});
	}, []);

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

	const selectedRoomName = resolvedKey.startsWith("room:") ? resolvedKey.slice("room:".length) : undefined;
	const rooms = roomMatches.filter((item) => isProjectRoomVisible(item.room, selectedRoomName));
	const direct = [...dmMatches, ...idleOnlineMatches];
	const isSearching = Boolean(search.trim());

	const renderThreadRow = (item: ThreadItem) => (
		<ThreadRow
			key={item.key}
			item={item}
			now={now}
			selected={resolvedKey === item.key}
			unread={item.kind === "room" && isUnread(item.room)}
			facts={threadFacts(item, projectsById)}
			embeddedInShell={embeddedInShell}
			face={
				item.kind === "room" ? (
					<Hash {...uiIcon(14)} />
				) : (
					<FaceMark face={agentFace({ sessionId: item.sessionId, model: item.model, state: item.state }, live)} dim={24} ring="live" />
				)
			}
			onSelect={() =>
				onSelectThread(item.kind === "room" ? { kind: "room", room: item.room.name } : { kind: "dm", sessionId: item.sessionId })
			}
		/>
	);

	const roomActions = (
		<>
			<IconButton
				label="Filter rooms and agents"
				size="icon-xs"
				onClick={() => {
					if (searchOpen && !isSearching) setSearchOpen(false);
					else openSearch();
				}}
				aria-pressed={searchOpen || isSearching}
				data-imessage-search-toggle=""
				{...tip("Filter rooms and agents")}
				className={cn("max-sm:size-11", (searchOpen || isSearching) && "bg-hover text-ink")}
			>
				<Search {...uiIcon(14)} />
			</IconButton>
			<IconButton
				label="New room"
				size="icon-xs"
				onClick={onNewRoom}
				data-imessage-new-room=""
				{...tip("New room")}
				className="max-sm:size-11"
			>
				<Plus {...uiIcon(14)} />
			</IconButton>
		</>
	);

	const content = (
		<>
			{!embeddedInShell && (
				<div data-chatrooms-header="" className="flex h-11 shrink-0 items-center border-b border-line px-4">
					<h1 className="truncate text-ui font-semibold text-ink">Chatrooms</h1>
				</div>
			)}
			<div className={cn("shrink-0", !embeddedInShell && "pt-3")}>
				<SidebarHeader heading="Rooms" headerAttr={embeddedInShell ? "data-chatrooms-header" : "data-rooms-header"} right={roomActions} />
			</div>

			<SidebarSearch
				inputRef={searchInputRef}
				open={searchOpen}
				value={search}
				onChange={onSearchChange}
				onClose={() => setSearchOpen(false)}
				onArrowDown={() => listRef.current?.querySelector<HTMLElement>("[data-imessage-thread]")?.focus()}
				placeholder="Filter rooms and agents…"
				ariaLabel="Search conversations by agent, project, or room"
				inputAttrs={{ "data-imessage-search": "", "data-rail-filter": "" }}
			/>

			{roomsError !== null && roomsError !== undefined && (
				<div
					role="alert"
					data-imessage-rooms-error=""
					className="mx-2 mb-2 flex items-start justify-between gap-2 rounded-sm bg-red-soft px-2.5 py-2 text-meta text-red"
				>
					<span className="min-w-0 flex-1">Couldn’t load rooms: {formatError(roomsError)}</span>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						disabled={retryingRooms}
						onClick={onRetryRooms}
						className="font-medium underline hover:no-underline"
					>
						{retryingRooms ? "Retrying…" : "Retry"}
					</Button>
				</div>
			)}

			<nav
				ref={listRef}
				aria-label="Conversations"
				className="min-h-0 flex-1 overflow-y-auto pb-3"
				data-imessage-threads=""
				data-tip-side="right"
			>
				{rooms.length === 0 && direct.length === 0 && (
					<p className="px-4 py-1.5 text-meta text-subtle" data-imessage-sidebar-empty="">
						{isSearching
							? `Nothing matches “${search.trim()}”.`
							: restingCount === 0
								? "No rooms or messages yet."
								: "No matching conversations."}
					</p>
				)}
				{rooms.length > 0 && (
					<section aria-label="Rooms" data-room-group="rooms">
						<ul className="space-y-0.5 px-2">{rooms.map(renderThreadRow)}</ul>
					</section>
				)}
				<section aria-label="Direct messages" data-room-group="direct" className="pt-3">
					<SidebarHeader
						heading="Direct messages"
						headerAttr="data-direct-header"
						right={
							<IconButton
								label="Message an agent"
								size="icon-xs"
								onClick={onMessageAgent}
								data-imessage-new-dm=""
								{...tip("Message an agent")}
								className="max-sm:size-11"
							>
								<Plus {...uiIcon(14)} />
							</IconButton>
						}
					/>
					{direct.length > 0 && <ul className="space-y-0.5 px-2">{direct.map(renderThreadRow)}</ul>}
				</section>
			</nav>
		</>
	);

	if (embeddedInShell) {
		return (
			<div aria-label="Conversation directory" data-chatrooms-sidebar="" className="flex min-h-0 flex-1 flex-col select-none">
				{content}
			</div>
		);
	}

	return (
		<aside
			aria-label="Conversation directory"
			data-chatrooms-sidebar=""
			className={cn(
				"@container/sidebar flex min-h-0 w-full flex-col border-line bg-sidebar select-none md:w-[272px] md:shrink-0 md:border-r",
				hiddenOnMobile && "max-md:hidden",
			)}
		>
			{content}
		</aside>
	);
}
