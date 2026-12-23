import type { ReactNode } from "react";
import { formatRelative } from "../../lib/format";
import { Icon } from "../icons";
import { cx, Segmented } from "../ui";
import { formatError, isProjectRoomVisible, roomKindOf, STATE_WORD } from "./helpers";
import { RepBadge, SessionName, StateDot } from "./primitives";
import type { DmThread, RoomThread, ThreadFilter, ThreadItem, ThreadSelection } from "./types";

function ThreadRow({
	item,
	selected,
	now,
	onSelect,
}: {
	item: ThreadItem;
	selected: boolean;
	now: number;
	onSelect: () => void;
}) {
	const rowClasses = cx(
		"relative flex w-full flex-col gap-0.5 px-3.5 py-2.5 text-left transition-colors duration-100",
		selected
			? "bg-accent-soft text-ink before:absolute before:inset-y-1.5 before:left-0 before:w-[2px] before:rounded-r-full before:bg-accent"
			: "text-ink hover:bg-hover",
	);
	if (item.kind === "room") {
		const total = item.room.members.length;
		const onlineCount = item.room.members.filter((m) => m.online || m.state !== "offline").length;
		const anyBusy = item.room.members.some((m) => m.state === "busy");
		const hasRep = Boolean(item.room.representative && item.room.members.some((m) => m.sessionId === item.room.representative));
		const repos = [...new Set(item.room.members.map((m) => m.project).filter(Boolean))];
		const statusText = total === 0 ? "0 members" : `${onlineCount}/${total} online`;
		const meta = [statusText, ...repos].join(" · ");
		return (
			<li className="border-b border-line/80 last:border-b-0">
				<button
					type="button"
					onClick={onSelect}
					data-imessage-thread={item.key}
					aria-current={selected ? "true" : undefined}
					className={rowClasses}
				>
					<span className="flex min-w-0 items-center gap-1.5">
						{anyBusy && <StateDot state="busy" />}
						<span className="mono min-w-0 flex-1 truncate !text-[13.5px] leading-5 font-semibold">#{item.room.name}</span>
						{hasRep && <RepBadge />}
						{item.lastAt > 0 && (
							<span className="tnum shrink-0 text-[11.5px] text-subtle">
								{formatRelative(new Date(item.lastAt).toISOString(), now)}
							</span>
						)}
					</span>
					<span className="tnum truncate text-[12px] text-muted">{meta}</span>
					<span className="truncate text-[12.5px] text-ink/85">{item.preview}</span>
				</button>
			</li>
		);
	}

	const meta = [item.project !== "—" ? item.project : "", item.device].filter(Boolean).join(" · ") || "—";
	return (
		<li className="border-b border-line/80 last:border-b-0">
			<button
				type="button"
				onClick={onSelect}
				data-imessage-thread={item.key}
				aria-current={selected ? "true" : undefined}
				className={rowClasses}
			>
				<span className="flex min-w-0 items-center gap-2">
					<StateDot state={item.state} />
					<span className={cx("min-w-0 flex-1 truncate text-[13px] leading-5 font-semibold", !item.named && "mono")}>
						<SessionName label={item.label} title={item.title} />
					</span>
					{item.lastAt > 0 && (
						<span className="tnum shrink-0 text-[11.5px] text-subtle">
							{formatRelative(new Date(item.lastAt).toISOString(), now)}
						</span>
					)}
				</span>
				<span className="truncate text-[12px] text-muted">
					<span className="sr-only">{STATE_WORD[item.state]} · </span>
					{meta}
				</span>
				<span className="truncate text-[12.5px] text-ink/85">{item.preview}</span>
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
	groupKind?: "workspace" | "project" | "custom" | "direct";
	children: ReactNode;
}) {
	return (
		<section aria-label={title} data-room-group={groupKind} className="border-t border-line first:border-t-0">
			<div className="flex items-baseline justify-between border-b border-line bg-soft/75 px-3.5 py-1.5 text-[11px] font-semibold tracking-[0.05em] text-muted uppercase">
				<span>{title}</span>
				<span className="tnum font-medium text-subtle">{count}</span>
			</div>
			<ul>{children}</ul>
		</section>
	);
}

export function Sidebar({
	hiddenOnMobile,
	filter,
	onFilterChange,
	search,
	onSearchChange,
	totalThreads,
	searchMatchedCount,
	roomMatches,
	dmMatches,
	visibleThreads,
	resolvedKey,
	now,
	roomsError,
	retryingRooms,
	onRetryRooms,
	onNewRoom,
	onSelectThread,
}: {
	hiddenOnMobile: boolean;
	filter: ThreadFilter;
	onFilterChange: (next: ThreadFilter) => void;
	search: string;
	onSearchChange: (next: string) => void;
	totalThreads: number;
	searchMatchedCount: number;
	roomMatches: readonly RoomThread[];
	dmMatches: readonly DmThread[];
	visibleThreads: readonly ThreadItem[];
	resolvedKey: string;
	now: number;
	roomsError: unknown;
	retryingRooms: boolean;
	onRetryRooms: () => void;
	onNewRoom: () => void;
	onSelectThread: (next: ThreadSelection) => void;
}) {
	const selectedRoomName = resolvedKey.startsWith("room:") ? resolvedKey.slice("room:".length) : undefined;
	const visibleRoomMatches = roomMatches.filter((item) => isProjectRoomVisible(item.room, selectedRoomName));
	const workspaceRooms = visibleRoomMatches.filter((item) => roomKindOf(item.room) === "workspace");
	const projectRooms = visibleRoomMatches.filter((item) => roomKindOf(item.room) === "project");
	const customRooms = visibleRoomMatches.filter((item) => roomKindOf(item.room) === "custom");
	const hasCategorizedRooms = workspaceRooms.length > 0 || projectRooms.length > 0;
	const filteredVisibleThreads = filter === "rooms"
		? visibleRoomMatches
		: filter === "all"
			? [...visibleRoomMatches, ...dmMatches]
			: visibleThreads;

	const renderThreadRow = (item: ThreadItem) => (
		<ThreadRow
			key={item.key}
			item={item}
			now={now}
			selected={resolvedKey === item.key}
			onSelect={() =>
				onSelectThread(item.kind === "room" ? { kind: "room", room: item.room.name } : { kind: "dm", sessionId: item.sessionId })
			}
		/>
	);

	const renderRoomGroups = () => {
		if (visibleRoomMatches.length === 0) return null;
		if (!hasCategorizedRooms) {
			return filter === "all" ? (
				<ThreadGroup title="Rooms" count={customRooms.length} groupKind="custom">
					{customRooms.map(renderThreadRow)}
				</ThreadGroup>
			) : (
				<ul>{customRooms.map(renderThreadRow)}</ul>
			);
		}
		return (
			<>
				{workspaceRooms.length > 0 && (
					<ThreadGroup title="Workspace Rooms" count={workspaceRooms.length} groupKind="workspace">
						{workspaceRooms.map(renderThreadRow)}
					</ThreadGroup>
				)}
				{projectRooms.length > 0 && (
					<ThreadGroup title="Project Peer Rooms" count={projectRooms.length} groupKind="project">
						{projectRooms.map(renderThreadRow)}
					</ThreadGroup>
				)}
				{customRooms.length > 0 && (
					<ThreadGroup title="Custom Rooms" count={customRooms.length} groupKind="custom">
						{customRooms.map(renderThreadRow)}
					</ThreadGroup>
				)}
			</>
		);
	};

	return (
		<aside
			aria-label="Thread directory"
			className={cx(
				"flex min-h-0 w-full flex-col border-line bg-sidebar md:w-[276px] md:shrink-0 md:border-r",
				hiddenOnMobile && "max-md:hidden",
			)}
		>
			<div className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
				<h1 className="text-[15.5px] leading-6 font-semibold tracking-[-0.01em]">Chatrooms</h1>
				<button
					type="button"
					onClick={onNewRoom}
					data-imessage-new-room=""
					className="inline-flex h-7 items-center gap-1.5 rounded-sm border border-line-strong bg-raised px-2.5 text-[12.5px] font-medium whitespace-nowrap text-ink transition-colors duration-150 hover:bg-hover"
				>
					<Icon name="plus" size={13} />
					New room
				</button>
			</div>

			<div className="space-y-2 border-b border-line px-3 py-2.5">
				<Segmented
					fullWidth
					size="sm"
					label="Filter conversations"
					value={filter}
					options={[
						["all", `All ${searchMatchedCount === roomMatches.length + dmMatches.length ? visibleRoomMatches.length + dmMatches.length : searchMatchedCount}`],
						["rooms", `Rooms ${visibleRoomMatches.length}`],
						["direct", `Direct ${dmMatches.length}`],
					]}
					onChange={onFilterChange}
				/>
				<div className="flex h-8 min-w-0 items-center gap-1.5 rounded-[5px] border border-line bg-raised px-2.5 text-muted transition-colors duration-150 hover:border-line-strong focus-within:border-accent">
					<Icon name="search" size={13} className="shrink-0" />
					<input
						type="search"
						value={search}
						onChange={(e) => onSearchChange(e.target.value)}
						placeholder="Search rooms or sessions"
						aria-label="Search conversations by agent, project, or room"
						data-imessage-search=""
						className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-subtle"
					/>
				</div>
			</div>

			{roomsError !== null && roomsError !== undefined && (
				<div
					role="alert"
					data-imessage-rooms-error=""
					className="flex items-start justify-between gap-2 border-b border-line bg-red-soft px-3.5 py-2 text-[12px] text-red"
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

			<nav aria-label="Conversations" className="min-h-0 flex-1 overflow-y-auto" data-imessage-threads="">
				{filteredVisibleThreads.length === 0 ? (
					<p className="px-4 py-10 text-center text-[12.5px] text-muted">
						{totalThreads === 0
							? "No conversations yet. Sessions appear here while online; create a room to bring several together."
							: search.trim()
								? `Nothing matches “${search.trim()}”.`
								: filter === "rooms"
									? "No chatrooms yet."
									: "No direct conversations yet."}
					</p>
				) : filter === "all" ? (
					<>
						{renderRoomGroups()}
						{dmMatches.length > 0 && (
							<ThreadGroup title="Direct" count={dmMatches.length} groupKind="direct">
								{dmMatches.map(renderThreadRow)}
							</ThreadGroup>
						)}
					</>
				) : filter === "rooms" ? (
					renderRoomGroups()
				) : (
					<ul>{filteredVisibleThreads.map(renderThreadRow)}</ul>
				)}
			</nav>
		</aside>
	);
}
