import { AlertCircle, ArrowLeft, MessageSquarePlus, MessagesSquare, Plus } from "lucide-react";
import type { MutableRefObject } from "react";
import type { OnlineSession, RelayEvent } from "../lib/types";
import { BAR_BUTTON, SidebarGlyph } from "../nodes/chrome/Chrome";
import { tip } from "../nodes/chrome/Tooltips";
import type { PageCommands } from "../nodes/keys";
import { UI_ICON_STROKE } from "./icons";
import { Composer } from "./messenger/Composer";
import { formatError, isManagedRoom, ROOM_NAME_RE } from "./messenger/helpers";
import { MessageList } from "./messenger/MessageList";
import { MessageReader } from "./messenger/MessageReader";
import { DeleteRoomDialog, MessageSessionDialog, NewRoomDialog } from "./messenger/RoomDialogs";
import { RoomMembersRail } from "./messenger/RoomMembersRail";
import { Sidebar } from "./messenger/Sidebar";
import { DmHeader, RoomHeader } from "./messenger/ThreadHeader";
import type { ThreadSelection } from "./messenger/types";
import { type MessengerController, useMessengerController } from "./messenger/useMessengerController";
import { RoomBoard } from "./RoomBoard";
import { cx } from "./ui";
import { Button } from "./ui-shadcn/button";

export type { ThreadSelection } from "./messenger/types";
export { type MessengerController, useMessengerController } from "./messenger/useMessengerController";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

export function MessengerSidebarView({
	ctrl,
	embeddedInShell = false,
	darwinDesktop = false,
	onCollapse,
	commands,
}: {
	ctrl: MessengerController;
	embeddedInShell?: boolean;
	darwinDesktop?: boolean;
	onCollapse?: () => void;
	commands?: MutableRefObject<PageCommands>;
}) {
	const { data } = ctrl;
	return (
		<Sidebar
			embeddedInShell={embeddedInShell}
			darwinDesktop={darwinDesktop}
			onCollapse={onCollapse}
			commands={commands}
			hiddenOnMobile={!embeddedInShell && ctrl.mobileView === "chat"}
			search={ctrl.search}
			onSearchChange={ctrl.setSearch}
			restingCount={data.restingThreads.length}
			onlineSessionCount={ctrl.sessions.length}
			roomMatches={data.roomMatches}
			dmMatches={data.dmMatches}
			idleOnlineMatches={data.idleOnlineMatches}
			resolvedKey={data.resolvedKey}
			now={ctrl.now}
			roomsError={data.roomsError}
			retryingRooms={data.roomsQuery.isFetching}
			onRetryRooms={() => void data.roomsQuery.refetch()}
			onNewRoom={() => ctrl.setNewRoomPrefill("")}
			onMessageSession={() => ctrl.setNewDmOpen(true)}
			onSelectThread={ctrl.selectThread}
		/>
	);
}

export function MessengerCanvasView({
	ctrl,
	embeddedInShell = false,
	sidebarOpen,
	onToggleSidebar,
	darwinDesktop = false,
}: {
	ctrl: MessengerController;
	embeddedInShell?: boolean;
	sidebarOpen?: boolean;
	onToggleSidebar?: () => void;
	darwinDesktop?: boolean;
}) {
	const { data, composer, topicEditor } = ctrl;
	const { resolvedSelection, activeRoom, activeDm, messages, messagesById } = data;

	const showFallbackTopBar = sidebarOpen === false && Boolean(onToggleSidebar);

	const emptyConversation =
		resolvedSelection?.kind === "room" && activeRoom ? (
			<div className="mx-auto max-w-[54ch] px-6 py-16 text-center text-[13px] text-muted">
				<p className="text-[14px] font-medium text-ink">
					Nothing posted in <span className="mono">#{activeRoom.name}</span> yet
				</p>
				<p className="mt-1">
					Choose who to notify below to wake those agents, or type <code className="code-chip">@</code> in your message. Posts
					that notify no one stay in the room’s history for <code className="code-chip">relay_room</code>.
				</p>
			</div>
		) : resolvedSelection?.kind === "dm" && activeDm ? (
			<div className="mx-auto max-w-[54ch] px-6 py-16 text-center text-[13px] text-muted">
				<p className="text-[14px] font-medium text-ink">No messages with {activeDm.label} yet</p>
				<p className="mt-1">
					What you send starts a turn in this session. Messages it exchanges with other sessions show up here too.
				</p>
			</div>
		) : null;

	return (
		<div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-page">
			{/* Center Conversation Sheet */}
			<div
				className={cx(
					"flex min-h-0 min-w-0 flex-1 flex-col bg-page",
					!embeddedInShell && ctrl.mobileView === "list" && "max-md:hidden",
				)}
			>
				{data.missingRoomName ? (
					<>
						{showFallbackTopBar && (
							<header
								className="flex h-11 shrink-0 items-center gap-2 border-b border-line bg-page px-4"
								{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
							>
								<button
									type="button"
									className={BAR_BUTTON}
									aria-pressed={false}
									aria-label="Show sidebar"
									onClick={onToggleSidebar}
									{...tip("Show sidebar", "sidebar.left")}
									data-toggle-rail=""
								>
									<SidebarGlyph open={false} />
								</button>
								<span className="text-[14px] font-semibold text-ink">Chatrooms</span>
							</header>
						)}
						<div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
							{!embeddedInShell && (
								<Button type="button" variant="outline" onClick={() => ctrl.setMobileView("list")} className="mb-4 md:hidden">
									<ArrowLeft size={14} {...ICON} />
									Threads
								</Button>
							)}
							<MessagesSquare size={22} {...ICON} className="text-subtle" />
							<p className="mt-3 text-[15px] font-medium text-ink">
								Room <span className="mono">#{data.missingRoomName}</span> does not exist
							</p>
							<p className="mt-1 max-w-[46ch] text-[13px] text-muted">
								It may have been deleted, or hasn’t been created yet.
							</p>
							{ROOM_NAME_RE.test(data.missingRoomName) && (
								<Button type="button" onClick={() => ctrl.setNewRoomPrefill(data.missingRoomName)} className="mt-4">
									<Plus size={14} {...ICON} />
									Create #{data.missingRoomName}
								</Button>
							)}
						</div>
					</>
				) : resolvedSelection?.kind === "room" && !activeRoom && data.roomLoadError ? (
					<>
						{showFallbackTopBar && (
							<header
								className="flex h-11 shrink-0 items-center gap-2 border-b border-line bg-page px-4"
								{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
							>
								<button
									type="button"
									className={BAR_BUTTON}
									aria-pressed={false}
									aria-label="Show sidebar"
									onClick={onToggleSidebar}
									{...tip("Show sidebar", "sidebar.left")}
									data-toggle-rail=""
								>
									<SidebarGlyph open={false} />
								</button>
								<span className="text-[14px] font-semibold text-ink">Chatrooms</span>
							</header>
						)}
						<div role="alert" data-imessage-room-error="" className="flex flex-1 flex-col items-center justify-center p-8 text-center">
							{!embeddedInShell && (
								<Button type="button" variant="outline" onClick={() => ctrl.setMobileView("list")} className="mb-4 md:hidden">
									<ArrowLeft size={14} {...ICON} />
									Threads
								</Button>
							)}
							<AlertCircle size={22} {...ICON} className="text-red" />
							<p className="mt-3 text-[15px] font-medium text-red">
								Couldn’t load <span className="mono">#{resolvedSelection.room}</span>
							</p>
							<p className="mt-1 max-w-[46ch] text-[13px] text-muted">{formatError(data.roomLoadError)}</p>
							<Button
								type="button"
								variant="outline"
								disabled={data.roomDetailQuery.isFetching}
								onClick={() => void Promise.all([data.roomsQuery.refetch(), data.roomDetailQuery.refetch()])}
								className="mt-4"
							>
								{data.roomDetailQuery.isFetching ? "Retrying…" : "Retry"}
							</Button>
						</div>
					</>
				) : !resolvedSelection || (!activeRoom && !activeDm) ? (
					<>
						{showFallbackTopBar && (
							<header
								className="flex h-11 shrink-0 items-center gap-2 border-b border-line bg-page px-4"
								{...(darwinDesktop ? { "data-electron-drag": "" } : {})}
							>
								<button
									type="button"
									className={BAR_BUTTON}
									aria-pressed={false}
									aria-label="Show sidebar"
									onClick={onToggleSidebar}
									{...tip("Show sidebar", "sidebar.left")}
									data-toggle-rail=""
								>
									<SidebarGlyph open={false} />
								</button>
								<span className="text-[14px] font-semibold text-ink">Chatrooms</span>
							</header>
						)}
						<div className="flex flex-1 flex-col items-center justify-center p-8 text-center" data-imessage-empty-canvas="">
							<MessagesSquare size={22} {...ICON} className="text-subtle" />
							<p className="mt-3 text-[14px] font-semibold text-ink">No active chatrooms</p>
							<p className="mt-1 max-w-[44ch] text-[13px] leading-[1.5] text-muted">
								Create a room to coordinate agents across repositories, or message a running session directly over relay.
							</p>
							<div className="mt-4 flex flex-wrap items-center justify-center gap-2">
								<Button type="button" onClick={() => ctrl.setNewRoomPrefill("")}>
									<Plus size={14} {...ICON} />
									New room
								</Button>
								<Button type="button" variant="outline" onClick={() => ctrl.setNewDmOpen(true)}>
									<MessageSquarePlus size={14} {...ICON} />
									Message session
								</Button>
							</div>
						</div>
					</>
				) : (
					<>
						{resolvedSelection.kind === "room" && activeRoom ? (
							<RoomHeader
								room={activeRoom}
								roomView={ctrl.roomView}
								onRoomViewChange={(next) => {
									ctrl.setReaderId(null);
									ctrl.setRoomView(next);
								}}
								managingMembers={ctrl.managingMembers}
								onToggleMembers={() => {
									ctrl.setReaderId(null);
									ctrl.setManagingMembers((v) => !v);
								}}
								onAskDelete={() => ctrl.setConfirmingDelete(true)}
								topicEditor={topicEditor}
								onBack={() => ctrl.setMobileView("list")}
								{...(sidebarOpen !== undefined ? { sidebarOpen } : {})}
								{...(onToggleSidebar ? { onToggleSidebar } : {})}
								darwinDesktop={darwinDesktop}
							/>
						) : resolvedSelection.kind === "dm" && activeDm ? (
							<DmHeader
								dm={activeDm}
								onBack={() => ctrl.setMobileView("list")}
								{...(sidebarOpen !== undefined ? { sidebarOpen } : {})}
								{...(onToggleSidebar ? { onToggleSidebar } : {})}
								darwinDesktop={darwinDesktop}
							/>
						) : null}

						{resolvedSelection.kind === "room" && ctrl.roomView === "board" ? (
							<RoomBoard room={resolvedSelection.room} now={ctrl.now} />
						) : (
							<>
								<MessageList
									streamRef={ctrl.streamRef}
									messages={messages}
									messagesById={messagesById}
									canLinkSession={data.canLinkSession}
									now={ctrl.now}
									readerMode={ctrl.readerMode}
									readerMessageId={ctrl.readerMessage?.id}
									highlightedId={ctrl.highlightedId}
									expanded={ctrl.expanded}
									scrolledUp={ctrl.scrolledUp}
									roomLoadError={data.roomLoadError}
									retryingRoom={data.roomDetailQuery.isFetching}
									onRetryRoom={() => void data.roomDetailQuery.refetch()}
									dmLoadError={data.dmLoadError}
									retryingDm={data.dmSessionQuery.isFetching}
									onRetryDm={() => void data.dmSessionQuery.refetch()}
									emptyConversation={emptyConversation}
									onAtBottomChange={(atBottom) => {
										ctrl.stickToBottom.current = atBottom;
										ctrl.setScrolledUp(!atBottom);
									}}
									onJumpLatest={() => {
										ctrl.stickToBottom.current = true;
										ctrl.setScrolledUp(false);
										ctrl.streamRef.current?.scrollTo({ top: ctrl.streamRef.current.scrollHeight, behavior: "smooth" });
									}}
									onRead={ctrl.onRead}
									onInspect={ctrl.onInspect}
									onReply={ctrl.onReply}
									onJumpToMessage={ctrl.jumpToMessage}
								/>

								<Composer
									selection={resolvedSelection}
									activeRoom={activeRoom}
									activeDm={activeDm}
									replyTo={ctrl.replyTo}
									onClearReply={() => ctrl.setReplyTo(null)}
									composer={composer}
								/>
							</>
						)}
					</>
				)}
			</div>

			{/* Right Unified Inspector Rail (slide-over backdrop on <xl, docked 3rd column on xl+) */}
			{ctrl.inspectorOpen && (
				<div
					className="fixed inset-0 z-20 bg-black/25 dark:bg-black/50 xl:hidden"
					onClick={ctrl.closeInspector}
					aria-hidden="true"
				/>
			)}
			{ctrl.managingMembers && activeRoom ? (
				<RoomMembersRail
					room={activeRoom}
					onlineSessions={ctrl.sessions}
					memberBusyId={data.memberBusyId}
					onToggleMember={data.handleToggleRoomMember}
					onToggleRepresentative={data.handleToggleRepresentative}
					onClose={() => ctrl.setManagingMembers(false)}
				/>
			) : ctrl.readerMessage ? (
				<MessageReader
					message={ctrl.readerMessage}
					onClose={() => ctrl.setReaderId(null)}
					onJumpToMessage={ctrl.jumpToMessage}
					hasParentInStream={Boolean(ctrl.readerMessage.replyTo && messagesById.has(ctrl.readerMessage.replyTo))}
				/>
			) : null}

			{ctrl.newRoomPrefill !== null && (
				<NewRoomDialog
					initialName={ctrl.newRoomPrefill}
					sessions={ctrl.sessions}
					onCancel={() => ctrl.setNewRoomPrefill(null)}
					onCreated={(roomName) => {
						ctrl.setNewRoomPrefill(null);
						ctrl.selectThread({ kind: "room", room: roomName });
					}}
				/>
			)}

			{ctrl.newDmOpen && (
				<MessageSessionDialog
					sessions={ctrl.sessions}
					onCancel={() => ctrl.setNewDmOpen(false)}
					onSelectSession={(sessionId) => {
						ctrl.setNewDmOpen(false);
						ctrl.selectThread({ kind: "dm", sessionId });
						requestAnimationFrame(() => composer.focusInput());
					}}
				/>
			)}

			{ctrl.confirmingDelete && activeRoom && !isManagedRoom(activeRoom) && (
				<DeleteRoomDialog
					room={activeRoom}
					onCancel={() => ctrl.setConfirmingDelete(false)}
					onDelete={data.handleDeleteRoom}
				/>
			)}
		</div>
	);
}

export function Messenger({
	sessions,
	events,
	now,
	selectedThread,
	hasUrlSelection = false,
	onSelectThread,
}: {
	sessions: readonly OnlineSession[];
	events: readonly RelayEvent[];
	now: number;
	selectedThread?: ThreadSelection | null;
	hasUrlSelection?: boolean;
	onSelectThread?: (thread: ThreadSelection | null) => void;
}) {
	const ctrl = useMessengerController({
		sessions,
		events,
		now,
		selectedThread,
		hasUrlSelection,
		onSelectThread,
	});

	return (
		<section
			aria-label="Messages and chatrooms"
			data-imessage=""
			className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-page md:flex-row"
		>
			<MessengerSidebarView ctrl={ctrl} />
			<MessengerCanvasView ctrl={ctrl} />
		</section>
	);
}
