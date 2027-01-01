import { type MutableRefObject, useCallback, useMemo } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import type { DocumentPlaces } from "../../components/DocumentEmbed";
import { useSigningOut } from "../../components/Layout";
import {
	MessengerCanvasView,
	type MessengerController,
	MessengerSidebarView,
	type ThreadSelection,
	useMessengerController,
} from "../../components/Messenger";
import { liveAgentsOf, NO_LIVE_AGENTS } from "../../components/messenger/memberFace";
import type { DocumentBesideParts, RoomDocumentsSetup } from "../../components/RoomDocumentPane";
import { cn, ErrorState, SkeletonLines } from "../../components/ui";
import { useApi } from "../../lib/api";
import { DOCUMENT_ID, type RoomReturn, serverAddress } from "../../lib/documentRefs";
import { usePhoneViewport } from "../../lib/phone";
import { useDocumentsReachable, useRelayLiveFeed } from "../../lib/relay";
import { ShowSidebarButton, useTopBar } from "../../nodes/chrome/SidebarColumn";
import type { NodesSnapshot } from "../../nodes/client";
import type { PageCommands } from "../../nodes/keys";
import { SidebarHeader } from "../../nodes/workspace/sidebarShared";
import { RelayOff } from "../ActiveSessions";
import { documentWorkspaceUrl } from "./store";

export interface ChatroomsWorkspaceController {
	availability: ReturnType<typeof useRelayLiveFeed>["availability"];
	healthError: unknown;
	retryHealth: () => void;
	messenger: MessengerController;
	/** Undefined while the server offers no documents. */
	documents?: RoomDocumentPlaces;
}

/** Where a document of a room can open. `openId` and `openBeside` count only where the canvas has the parts for a pane. */
interface RoomDocumentPlaces extends Pick<DocumentPlaces, "server" | "openId" | "openFull" | "showTrash"> {
	openBeside?: (id: string) => void;
}

/**
 * Workbench Chatrooms domain controller powering the native recessed sidebar (`ChatroomsWorkbenchSidebar`)
 * and inset conversation canvas (`ChatroomsWorkbenchCanvas`). Pauses all relay polling while inactive.
 */
export function useChatroomsWorkspace({
	enabled,
	baseRoute = "/workspace/chatrooms",
	snapshot,
}: {
	enabled: boolean;
	baseRoute?: string;
	/** The connected machines, whose agents show what they do now. */
	snapshot?: NodesSnapshot;
}): ChatroomsWorkspaceController {
	const navigate = useNavigate();
	const { room: roomParam } = useParams();
	const [searchParams] = useSearchParams();
	const { pathname, search } = useLocation();
	const { signingOut } = useSigningOut();
	const api = useApi();
	const phone = usePhoneViewport();
	const { documents: documentsOn } = useDocumentsReachable();
	const server = documentsOn ? serverAddress(api.url("")) : undefined;
	const liveAgents = useMemo(() => (enabled && snapshot ? liveAgentsOf(snapshot) : NO_LIVE_AGENTS), [enabled, snapshot]);

	const dmParam = !roomParam ? searchParams.get("dm") : null;
	const hasUrlSelection = Boolean(roomParam || dmParam);

	const selectedThread = useMemo<ThreadSelection | null>(() => {
		if (!enabled) return null;
		if (roomParam) return { kind: "room", room: roomParam.replace(/^#/, "") };
		if (dmParam) return { kind: "dm", sessionId: dmParam };
		return null;
	}, [enabled, roomParam, dmParam]);

	const handleSelectThread = useCallback(
		(next: ThreadSelection | null) => {
			if (!next) {
				navigate(baseRoute, { replace: true });
				return;
			}
			if (next.kind === "room") {
				navigate(`${baseRoute}/${encodeURIComponent(next.room)}`);
			} else {
				navigate(`${baseRoute}?dm=${encodeURIComponent(next.sessionId)}`);
			}
		},
		[baseRoute, navigate],
	);

	const { health, sessions, events, availability, now, live, sessionsLoaded } = useRelayLiveFeed({
		signingOut,
		enabled,
		cancelRoomQueries: true,
		tickOnlyWhenOn: true,
		roomUpdates: true,
	});

	const messenger = useMessengerController({
		enabled: enabled && availability === "on",
		sessions: sessions.data?.items ?? [],
		events: events.data?.items ?? [],
		now,
		selectedThread,
		hasUrlSelection,
		onSelectThread: handleSelectThread,
		liveAgents,
		live,
		sessionsLoaded,
		...(server !== undefined ? { documentsServer: server } : {}),
	});

	const docParam = searchParams.get("doc");
	// A phone has no room beside the room.
	const openId = enabled && !phone && docParam && DOCUMENT_ID.test(docParam) ? docParam : undefined;
	/** The room on the screen, also where the address leaves the choice to the page: a way back must not lead to another one. */
	const { resolvedSelection, activeDm } = messenger.data;
	const roomAddress = (doc: string | undefined): string => {
		const params = new URLSearchParams(hasUrlSelection ? search : "");
		params.delete("doc");
		let path = hasUrlSelection ? pathname : baseRoute;
		if (!hasUrlSelection && resolvedSelection?.kind === "room") path = `${baseRoute}/${encodeURIComponent(resolvedSelection.room)}`;
		if (!hasUrlSelection && resolvedSelection?.kind === "dm") params.set("dm", resolvedSelection.sessionId);
		if (doc) params.set("doc", doc);
		return params.size > 0 ? `${path}?${params}` : path;
	};
	const documents: RoomDocumentPlaces | undefined =
		server === undefined
			? undefined
			: {
					server,
					...(openId ? { openId } : {}),
					openFull: (id) => {
						const name = resolvedSelection?.kind === "room" ? `#${resolvedSelection.room}` : (activeDm?.label ?? "Chatrooms");
						const room: RoomReturn = { name, address: roomAddress(openId) };
						navigate(documentWorkspaceUrl(id), { state: { room } });
					},
					// Back closes the first one that was opened. Closing it by hand leaves no step that would only open it again.
					...(!phone && {
						openBeside: (id: string) => navigate(roomAddress(id === openId ? undefined : id), { replace: openId !== undefined }),
					}),
					showTrash: () => navigate(`${documentWorkspaceUrl()}?trash=1`),
				};

	return {
		availability,
		healthError: health.error,
		retryHealth: () => void health.refetch(),
		messenger,
		...(documents ? { documents } : {}),
	};
}

export function ChatroomsWorkbenchSidebar({
	ctrl,
	commands,
	onNavigate,
}: {
	ctrl: ChatroomsWorkspaceController;
	commands?: MutableRefObject<PageCommands>;
	onNavigate?: () => void;
}) {
	if (ctrl.availability !== "on") {
		return (
			<div className="flex min-h-0 flex-1 flex-col select-none" data-chatrooms-sidebar="">
				<SidebarHeader heading="Chatrooms" headerAttr="data-chatrooms-header" />
				<div className="px-3 py-4 text-meta text-subtle">
					{ctrl.availability === "loading" ? "Loading chatrooms…" : "Relay is unavailable."}
				</div>
			</div>
		);
	}
	return <MessengerSidebarView ctrl={ctrl.messenger} embeddedInShell commands={commands} onNavigate={onNavigate} />;
}

/** What only the connected shell can give the rooms. */
export interface ChatroomsShellParts {
	beside?: DocumentBesideParts;
	onOpenAgent?: (sessionId: string) => void;
	onOpenBot?: (botId: string) => void;
}

export function ChatroomsWorkbenchCanvas({
	ctrl,
	beside,
	onOpenAgent,
	onOpenBot,
}: { ctrl: ChatroomsWorkspaceController } & ChatroomsShellParts) {
	const topBar = useTopBar();
	const fallbackBar = (
		<header
			data-imessage-header=""
			className={cn("flex h-11 shrink-0 items-center gap-2 border-b border-line bg-page px-4 max-sm:px-3", topBar.className)}
			{...topBar.attrs}
		>
			<ShowSidebarButton />
			<span className="text-ui font-semibold text-ink">Chatrooms</span>
		</header>
	);

	if (ctrl.availability === "loading") {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page text-ink" data-chatrooms-page="">
				{fallbackBar}
				<div className="p-6">
					<SkeletonLines lines={4} />
				</div>
			</div>
		);
	}

	if (ctrl.availability === "error") {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-page text-ink" data-chatrooms-page="">
				{fallbackBar}
				<div className="mx-auto w-full max-w-[780px] px-6 py-8">
					<ErrorState error={ctrl.healthError} onRetry={ctrl.retryHealth} />
				</div>
			</div>
		);
	}

	if (ctrl.availability !== "on") {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-page text-ink" data-chatrooms-page="">
				{fallbackBar}
				<div className="mx-auto w-full max-w-[780px] px-6 py-8">
					<RelayOff availability={ctrl.availability} />
				</div>
			</div>
		);
	}

	let documents: RoomDocumentsSetup | undefined;
	if (ctrl.documents) {
		const { openId, openBeside, ...places } = ctrl.documents;
		documents =
			beside && openBeside
				? { places: { ...places, ...(openId ? { openId } : {}), open: openBeside }, beside }
				: { places: { ...places, open: places.openFull } };
	}
	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page text-ink" data-chatrooms-page="" data-imessage="">
			<MessengerCanvasView
				ctrl={ctrl.messenger}
				embeddedInShell
				{...(documents ? { documents } : {})}
				{...(onOpenAgent ? { onOpenAgent } : {})}
				{...(onOpenBot ? { onOpenBot } : {})}
			/>
		</div>
	);
}
