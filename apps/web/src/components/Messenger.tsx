import { AlertCircle, ArrowLeft, MessageSquarePlus, MessagesSquare, Plus } from "lucide-react";
import { type MutableRefObject, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useApi } from "../lib/api";
import { serverAddress } from "../lib/documentRefs";
import { useMediaQuery } from "../lib/hooks";
import type { OnlineSession, RelayEvent, RelayRoom } from "../lib/types";
import { ShowSidebarButton, useTopBar } from "../nodes/chrome/SidebarColumn";
import type { PageCommands } from "../nodes/keys";
import { DocumentPlacesContext, useRoomDocumentRows } from "./DocumentEmbed";
import { uiIcon } from "./icons";
import { Composer } from "./messenger/Composer";
import { formatError, isManagedRoom, ROOM_NAME_RE } from "./messenger/helpers";
import { MessageList } from "./messenger/MessageList";
import { MessageReader } from "./messenger/MessageReader";
import { AddAgentDialog, DeleteRoomDialog, MessageAgentDialog, NewRoomDialog } from "./messenger/RoomDialogs";
import { RoomMembersRail } from "./messenger/RoomMembersRail";
import { Sidebar } from "./messenger/Sidebar";
import { DmHeader, RoomHeader } from "./messenger/ThreadHeader";
import type { ChatMessage, ThreadSelection } from "./messenger/types";
import { type MessengerController, type UseMessengerControllerParams, useMessengerController } from "./messenger/useMessengerController";
import { RoomDocumentPane, type RoomDocumentsSetup } from "./RoomDocumentPane";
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
			live={ctrl.live}
			isUnread={ctrl.isUnread}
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
			onMessageAgent={() => {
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

/** What a room keeps beside a document, and the least a document can be used at. */
const ROOM_MIN = 480;
const DOCUMENT_MIN = 560;
/** Their split view needs the width more than the room does. */
const WIDE_DOCUMENTS = new Set(["latex", "typst", "web"]);
const DOCUMENT_WIDTH = `clamp(${DOCUMENT_MIN}px, 100% - 640px, 720px)`;
const WIDE_DOCUMENT_WIDTH = `min(720px, 100% - ${ROOM_MIN}px)`;

/** Whether a room and a document fit side by side. Until the canvas has a width, the window decides alone. */
function useFitsDocument(canvas: RefObject<HTMLElement | null>): boolean {
	const [fits, setFits] = useState(true);
	useLayoutEffect(() => {
		const node = canvas.current;
		if (!node) return;
		const measure = () => setFits(node.clientWidth === 0 || node.clientWidth >= ROOM_MIN + DOCUMENT_MIN);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [canvas]);
	return fits;
}

interface MessengerCanvasProps {
	ctrl: MessengerController;
	embeddedInShell?: boolean;
	/** Documents in messages, and beside the room. Without it an id in a message stays text. */
	documents?: RoomDocumentsSetup;
	onOpenAgent?: (sessionId: string) => void;
	onOpenBot?: (botId: string) => void;
}

export function MessengerCanvasView(props: MessengerCanvasProps) {
	return (
		<DocumentPlacesContext.Provider value={props.documents?.places}>
			<MessengerCanvas {...props} />
		</DocumentPlacesContext.Provider>
	);
}

function MessengerCanvas({ ctrl, embeddedInShell = false, documents, onOpenAgent, onOpenBot }: MessengerCanvasProps) {
	const api = useApi();
	const { data, composer, topicEditor, setRoomShown, setReaderId, streamRef, stickToBottom, readerMode: wide } = ctrl;
	const { resolvedSelection, activeRoom, activeDm, messages, messagesById } = data;
	const canvasRef = useRef<HTMLDivElement>(null);
	const narrow = useMediaQuery("(max-width: 767px)");
	const shown = embeddedInShell || !narrow || ctrl.mobileView === "chat";
	useLayoutEffect(() => {
		setRoomShown(shown);
		return () => setRoomShown(false);
	}, [shown, setRoomShown]);

	// One right slot: the document, else the details of a message, else the members.
	const beside = documents?.beside;
	const places = documents?.places;
	const documentId = beside && (activeRoom || activeDm) ? places?.openId : undefined;
	const documentType = useRoomDocumentRows(documentId ? [documentId] : [])[0]?.type;
	const fits = useFitsDocument(canvasRef);
	const documentDocked = wide && fits;
	const closeDocument = () => {
		if (documentId) places?.open(documentId);
	};
	const { readerMessage } = ctrl;
	const membersShown = ctrl.membersShown && !documentId;
	// The members come back when a document closes, not the details that stood there before it.
	useEffect(() => {
		if (documentId) setReaderId(null);
	}, [documentId, setReaderId]);

	// Beside something else the lines are shorter and the stream is higher: its end stays its end.
	const slot = documentId ? documentDocked && "document" : wide && ((readerMessage && "details") || (membersShown && "members"));
	useLayoutEffect(() => {
		const node = streamRef.current;
		if (slot !== undefined && node && stickToBottom.current) node.scrollTop = node.scrollHeight;
	}, [slot, streamRef, stickToBottom]);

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
			</div>
		) : resolvedSelection?.kind === "dm" && activeDm ? (
			<div className="mx-auto max-w-[54ch] px-6 py-16 text-center text-ui text-muted">
				<p className="text-talk font-medium text-ink">No messages with {activeDm.label} yet</p>
			</div>
		) : null;

	const reader = (message: ChatMessage) => (
		<MessageReader
			message={message}
			onClose={() => setReaderId(null)}
			onJumpToMessage={ctrl.jumpToMessage}
			hasParentInStream={Boolean(message.replyTo && messagesById.has(message.replyTo))}
		/>
	);
	const members = (room: RelayRoom) => (
		<RoomMembersRail
			room={room}
			live={ctrl.live}
			bots={ctrl.roomBots}
			documentIds={ctrl.documentIds}
			memberBusyId={data.memberBusyId}
			onToggleMember={data.handleToggleRoomMember}
			onToggleRepresentative={data.handleToggleRepresentative}
			onMention={(token) => {
				// Over the room it would hide what was just written.
				if (!wide) ctrl.setMembers(false);
				composer.appendMentionToken?.(token);
			}}
			onAddAgent={() => ctrl.setAddingAgent(true)}
			canLinkSession={data.canLinkSession}
			onOpenAgent={onOpenAgent}
			onOpenBot={onOpenBot}
			docked={wide}
		/>
	);

	return (
		<div ref={canvasRef} data-imessage-canvas="" className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-page">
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
									Conversations
								</Button>
							)}
							<MessagesSquare {...uiIcon(16)} className="text-subtle" />
							<p className="mt-3 text-talk font-medium text-ink">
								Room <span className="mono">#{data.missingRoomName}</span> does not exist
							</p>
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
									Conversations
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
							<div className="mt-4 flex flex-wrap items-center justify-center gap-2">
								<Button type="button" onClick={() => ctrl.setNewRoomPrefill("")}>
									<Plus {...uiIcon(14)} />
									New room
								</Button>
								<Button type="button" variant="outline" onClick={() => ctrl.setNewDmOpen(true)}>
									<MessageSquarePlus {...uiIcon(14)} />
									Message an agent
								</Button>
							</div>
						</div>
					</>
				) : (
					<>
						{resolvedSelection.kind === "room" && activeRoom ? (
							<RoomHeader
								room={activeRoom}
								memberCount={ctrl.memberCount}
								membersShown={membersShown}
								onToggleMembers={() => {
									if (documentId) {
										closeDocument();
										ctrl.setMembers(true);
									} else ctrl.toggleMembers();
								}}
								roomLink={`${serverAddress(api.url(""))}${embeddedInShell ? "workspace/" : ""}chatrooms/${encodeURIComponent(activeRoom.name)}`}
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

						<div className="flex min-h-0 min-w-0 flex-1">
							<div className="flex min-h-0 min-w-0 flex-1 flex-col">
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
									retryingRoom={data.roomDetailQuery.isFetching || data.loadingOlderRoom}
									onRetryRoom={() => void (data.olderRoomError ? data.loadOlderRoom() : data.roomDetailQuery.refetch())}
									dmLoadError={data.dmLoadError}
									retryingDm={data.dmSessionQuery.isFetching}
									onRetryDm={() => void data.dmSessionQuery.refetch()}
									emptyConversation={emptyConversation}
									faceOf={ctrl.faceOf}
									bots={data.bots}
									newAfterSeq={ctrl.newAfterSeq}
									hasOlder={data.hasOlderRoom}
									loadingOlder={data.loadingOlderRoom}
									onLoadOlder={data.olderRoomError ? undefined : () => void data.loadOlderRoom()}
									atRoomStart={resolvedSelection?.kind === "room" && data.hasOlderRoom === false}
									roomName={activeRoom?.name}
									threadKey={data.resolvedKey}
									onAtBottomChange={(atBottom) => {
										ctrl.stickToBottom.current = atBottom;
										ctrl.setScrolledUp(!atBottom);
									}}
									onJumpLatest={() => {
										ctrl.stickToBottom.current = true;
										ctrl.setScrolledUp(false);
										ctrl.streamRef.current?.scrollTo({ top: ctrl.streamRef.current.scrollHeight, behavior: "smooth" });
									}}
									onRead={(id) => {
										if (wide) closeDocument();
										ctrl.onRead(id);
									}}
									onInspect={(id) => {
										closeDocument();
										ctrl.onInspect(id);
									}}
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
									live={ctrl.live}
									beside={beside}
								/>
							</div>
							{wide && !documentId && (readerMessage ? reader(readerMessage) : membersShown && activeRoom ? members(activeRoom) : null)}
						</div>
					</>
				)}
			</div>

			{documentId && beside && documentDocked && (
				<div
					data-imessage-document="docked"
					className="flex min-h-0 shrink-0 flex-col border-l border-line"
					style={{ width: WIDE_DOCUMENTS.has(documentType ?? "") ? WIDE_DOCUMENT_WIDTH : DOCUMENT_WIDTH }}
				>
					<RoomDocumentPane
						key={documentId}
						id={documentId}
						beside={beside}
						onClose={closeDocument}
						onOpenFull={() => places?.openFull(documentId)}
					/>
				</div>
			)}
			{documentId && beside && !documentDocked && (
				<Sheet
					open
					modal={false}
					disablePointerDismissal
					onOpenChange={(open, details) => {
						// Escape belongs to the editor.
						if (!open && details.reason !== "escape-key") closeDocument();
					}}
				>
					<SheetContent
						side="right"
						container={canvasRef}
						aria-label="Document"
						aria-modal={false}
						onBackdropClick={closeDocument}
						data-imessage-document="sheet"
						className="w-[min(720px,100vw)] p-0"
					>
						<RoomDocumentPane
							key={documentId}
							id={documentId}
							beside={beside}
							onClose={closeDocument}
							onOpenFull={() => places?.openFull(documentId)}
						/>
					</SheetContent>
				</Sheet>
			)}
			{!wide && !documentId && readerMessage && (
				<Sheet open modal={false} disablePointerDismissal onOpenChange={(open) => !open && setReaderId(null)}>
					<SheetContent
						side="right"
						container={canvasRef}
						aria-label="Message details"
						aria-modal={false}
						onBackdropClick={() => setReaderId(null)}
						className="w-[min(400px,100vw)] p-0"
					>
						{reader(readerMessage)}
					</SheetContent>
				</Sheet>
			)}
			{!wide && !documentId && !readerMessage && membersShown && activeRoom && (
				<Sheet open modal={false} disablePointerDismissal onOpenChange={(open) => !open && ctrl.setMembers(false)}>
					<SheetContent
						side="right"
						container={canvasRef}
						aria-label="Room members"
						aria-modal={false}
						onBackdropClick={() => ctrl.setMembers(false)}
						className="w-[min(320px,100vw)] p-0"
					>
						{members(activeRoom)}
					</SheetContent>
				</Sheet>
			)}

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
				<MessageAgentDialog
					sessions={ctrl.sessions}
					onCancel={() => ctrl.setNewDmOpen(false)}
					onSelectSession={(sessionId) => {
						ctrl.setNewDmOpen(false);
						ctrl.selectThread({ kind: "dm", sessionId });
						requestAnimationFrame(() => composer.focusInput());
					}}
				/>
			)}

			{ctrl.addingAgent && activeRoom && !isManagedRoom(activeRoom) && (
				<AddAgentDialog
					room={activeRoom}
					onlineSessions={ctrl.sessions}
					memberBusyId={data.memberBusyId}
					onAdd={(sessionId) => data.handleToggleRoomMember(activeRoom.name, sessionId, false)}
					onCancel={() => ctrl.setAddingAgent(false)}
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
	liveAgents,
	documentsServer,
	live,
	sessionsLoaded,
	...canvas
}: Pick<UseMessengerControllerParams, "liveAgents" | "documentsServer" | "live" | "sessionsLoaded"> &
	Omit<MessengerCanvasProps, "ctrl" | "embeddedInShell"> & {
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
		liveAgents,
		documentsServer,
		live,
		sessionsLoaded,
	});

	return (
		<section
			aria-label="Messages and chatrooms"
			data-imessage=""
			className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-page md:flex-row"
		>
			<MessengerSidebarView ctrl={ctrl} />
			<MessengerCanvasView ctrl={ctrl} {...canvas} />
		</section>
	);
}
