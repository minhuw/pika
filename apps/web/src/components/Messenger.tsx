import { AlertCircle, ArrowLeft, MessageSquarePlus, MessagesSquare, Plus } from "lucide-react";
import { type MutableRefObject, useRef } from "react";
import type { OnlineSession, RelayEvent } from "../lib/types";
import { ShowSidebarButton, useTopBar } from "../nodes/chrome/SidebarColumn";
import type { PageCommands } from "../nodes/keys";
import { uiIcon } from "./icons";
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
import { cn, Sheet, SheetContent } from "./ui";
import { Button } from "./ui/button";

export type { ThreadSelection } from "./messenger/types";
export { type MessengerController, useMessengerController } from "./messenger/useMessengerController";

export function MessengerSidebarView({
	ctrl,
	embeddedInShell = false,
	commands,
	onNavigate,
}: {
	ctrl: MessengerController;
	embeddedInShell?: boolean;
	commands?: MutableRefObject<PageCommands>;
	onNavigate?: () => void;
}) {
	const { data } = ctrl;
	return (
		<Sidebar
			embeddedInShell={embeddedInShell}
			commands={commands}
			hiddenOnMobile={!embeddedInShell && ctrl.mobileView === "chat"}
			search={ctrl.search}
			onSearchChange={ctrl.setSearch}
			restingCount={data.restingThreads.length}
			onlineSessionCount={ctrl.sessions.length}
			roomMatches={data.roomMatches}
			dmMatches={data.dmMatches}
			idleOnlineMatches={data.idleOnlineMatches}
			projectsById={data.projectsById}
			resolvedKey={data.resolvedKey}
			now={ctrl.now}
			roomsError={data.roomsError}
			retryingRooms={data.roomsQuery.isFetching}
			onRetryRooms={() => void data.roomsQuery.refetch()}
			onNewRoom={() => {
				onNavigate?.();
				ctrl.setNewRoomPrefill("");
			}}
			onMessageSession={() => {
				onNavigate?.();
				ctrl.setNewDmOpen(true);
			}}
			onSelectThread={(next) => {
				onNavigate?.();
				ctrl.selectThread(next);
			}}
		/>
	);
}

export function MessengerCanvasView({ ctrl, embeddedInShell = false }: { ctrl: MessengerController; embeddedInShell?: boolean }) {
	const { data, composer, topicEditor } = ctrl;
	const { resolvedSelection, activeRoom, activeDm, messages, messagesById } = data;
	const canvasRef = useRef<HTMLDivElement>(null);
	const wide = ctrl.readerMode;
	const topBar = useTopBar();
	const fallbackBar = embeddedInShell ? (
		<header
			data-imessage-header=""
			className={cn("flex h-11 shrink-0 items-center gap-2 border-b border-line bg-page px-4 max-sm:px-3", topBar.className)}
			{...topBar.attrs}
		>
			<ShowSidebarButton />
			<span className="text-ui font-semibold text-ink">Chatrooms</span>
		</header>
	) : null;

	const emptyConversation =
		resolvedSelection?.kind === "room" && activeRoom ? (
			<div className="mx-auto max-w-[54ch] px-6 py-16 text-center text-ui text-muted">
				<p className="text-talk font-medium text-ink">
					Nothing posted in <span className="mono">#{activeRoom.name}</span> yet
				</p>
				<p className="mt-1">
					Choose who to notify below to wake those agents, or type <code className="code-chip">@</code> in your message. Posts that notify
					no one stay in the room’s history for <code className="code-chip">relay_room</code>.
				</p>
			</div>
		) : resolvedSelection?.kind === "dm" && activeDm ? (
			<div className="mx-auto max-w-[54ch] px-6 py-16 text-center text-ui text-muted">
				<p className="text-talk font-medium text-ink">No messages with {activeDm.label} yet</p>
				<p className="mt-1">What you send starts a turn in this session. Messages it exchanges with other sessions show up here too.</p>
			</div>
		) : null;

	return (
		<div ref={canvasRef} className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-page">
			{/* Center Conversation Sheet */}
			<div
				className={cn("flex min-h-0 min-w-0 flex-1 flex-col bg-page", !embeddedInShell && ctrl.mobileView === "list" && "max-md:hidden")}
			>
				{data.missingRoomName ? (
					<>
						{fallbackBar}
						<div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
							{!embeddedInShell && (
								<Button type="button" variant="outline" onClick={() => ctrl.setMobileView("list")} className="mb-4 md:hidden">
									<ArrowLeft {...uiIcon(14)} />
									Threads
								</Button>
							)}
							<MessagesSquare {...uiIcon(16)} className="text-subtle" />
							<p className="mt-3 text-talk font-medium text-ink">
								Room <span className="mono">#{data.missingRoomName}</span> does not exist
							</p>
							<p className="mt-1 max-w-[46ch] text-ui text-muted">It may have been deleted, or hasn’t been created yet.</p>
							{ROOM_NAME_RE.test(data.missingRoomName) && (
								<Button type="button" onClick={() => ctrl.setNewRoomPrefill(data.missingRoomName)} className="mt-4">
									<Plus {...uiIcon(14)} />
									Create #{data.missingRoomName}
								</Button>
							)}
						</div>
					</>
				) : resolvedSelection?.kind === "room" && !activeRoom && data.roomLoadError ? (
					<>
						{fallbackBar}
						<div role="alert" data-imessage-room-error="" className="flex flex-1 flex-col items-center justify-center p-8 text-center">
							{!embeddedInShell && (
								<Button type="button" variant="outline" onClick={() => ctrl.setMobileView("list")} className="mb-4 md:hidden">
									<ArrowLeft {...uiIcon(14)} />
									Threads
								</Button>
							)}
							<AlertCircle {...uiIcon(16)} className="text-red" />
							<p className="mt-3 text-talk font-medium text-red">
								Couldn’t load <span className="mono">#{resolvedSelection.room}</span>
							</p>
							<p className="mt-1 max-w-[46ch] text-ui text-muted">{formatError(data.roomLoadError)}</p>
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
						{fallbackBar}
						<div className="flex flex-1 flex-col items-center justify-center p-8 text-center" data-imessage-empty-canvas="">
							<MessagesSquare {...uiIcon(16)} className="text-subtle" />
							<p className="mt-3 text-talk font-semibold text-ink">No active chatrooms</p>
							<p className="mt-1 max-w-[44ch] text-ui leading-[1.5] text-muted">
								Create a room to coordinate agents across repositories, or message a running session directly over relay.
							</p>
							<div className="mt-4 flex flex-wrap items-center justify-center gap-2">
								<Button type="button" onClick={() => ctrl.setNewRoomPrefill("")}>
									<Plus {...uiIcon(14)} />
									New room
								</Button>
								<Button type="button" variant="outline" onClick={() => ctrl.setNewDmOpen(true)}>
									<MessageSquarePlus {...uiIcon(14)} />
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
								projectsById={data.projectsById}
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
								embeddedInShell={embeddedInShell}
								{...(!embeddedInShell ? { onBack: () => ctrl.setMobileView("list") } : {})}
							/>
						) : resolvedSelection.kind === "dm" && activeDm ? (
							<DmHeader
								dm={activeDm}
								embeddedInShell={embeddedInShell}
								{...(!embeddedInShell ? { onBack: () => ctrl.setMobileView("list") } : {})}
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
									key={data.resolvedKey}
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

			{/* Right Unified Inspector Rail: docked 3rd column on wide screens, Sheet slide-over below xl. */}
			{wide ? (
				ctrl.managingMembers && activeRoom ? (
					<RoomMembersRail
						room={activeRoom}
						onlineSessions={ctrl.sessions}
						bots={data.bots}
						memberBusyId={data.memberBusyId}
						onToggleMember={data.handleToggleRoomMember}
						onToggleRepresentative={data.handleToggleRepresentative}
						onMentionBot={composer.appendMentionToken}
						onClose={() => ctrl.setManagingMembers(false)}
					/>
				) : ctrl.readerMessage ? (
					<MessageReader
						message={ctrl.readerMessage}
						onClose={() => ctrl.setReaderId(null)}
						onJumpToMessage={ctrl.jumpToMessage}
						hasParentInStream={Boolean(ctrl.readerMessage.replyTo && messagesById.has(ctrl.readerMessage.replyTo))}
					/>
				) : null
			) : ctrl.managingMembers && activeRoom ? (
				<Sheet open modal={false} disablePointerDismissal onOpenChange={(open) => !open && ctrl.setManagingMembers(false)}>
					<SheetContent
						side="right"
						container={canvasRef}
						aria-label="Room members"
						aria-modal={false}
						onBackdropClick={() => ctrl.setManagingMembers(false)}
						className="top-11 bottom-11 h-auto w-[min(360px,100vw)] max-w-[360px] border-l border-line-strong p-0"
					>
						<RoomMembersRail
							room={activeRoom}
							onlineSessions={ctrl.sessions}
							bots={data.bots}
							memberBusyId={data.memberBusyId}
							onToggleMember={data.handleToggleRoomMember}
							onToggleRepresentative={data.handleToggleRepresentative}
							onMentionBot={composer.appendMentionToken}
							onClose={() => ctrl.setManagingMembers(false)}
						/>
					</SheetContent>
				</Sheet>
			) : ctrl.readerMessage ? (
				<Sheet open modal={false} disablePointerDismissal onOpenChange={(open) => !open && ctrl.setReaderId(null)}>
					<SheetContent
						side="right"
						container={canvasRef}
						aria-label="Message reader"
						aria-modal={false}
						onBackdropClick={() => ctrl.setReaderId(null)}
						className="top-11 bottom-11 h-auto w-[min(400px,100vw)] max-w-[400px] border-l border-line-strong p-0"
					>
						<MessageReader
							message={ctrl.readerMessage}
							onClose={() => ctrl.setReaderId(null)}
							onJumpToMessage={ctrl.jumpToMessage}
							hasParentInStream={Boolean(ctrl.readerMessage.replyTo && messagesById.has(ctrl.readerMessage.replyTo))}
						/>
					</SheetContent>
				</Sheet>
			) : null}

			{ctrl.newRoomPrefill !== null && (
				<NewRoomDialog
					initialName={ctrl.newRoomPrefill}
					sessions={ctrl.sessions}
					projects={data.projects}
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
				<DeleteRoomDialog room={activeRoom} onCancel={() => ctrl.setConfirmingDelete(false)} onDelete={data.handleDeleteRoom} />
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
