import { useCallback, useMemo } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { useSigningOut } from "../components/Layout";
import { Messenger, type ThreadSelection } from "../components/Messenger";
import type { RoomDocumentsSetup } from "../components/RoomDocumentPane";
import { ErrorState, Page, PageTitle, SkeletonLines } from "../components/ui";
import { useApi } from "../lib/api";
import { type RoomReturn, serverAddress } from "../lib/documentRefs";
import { useDocumentsReachable, useRelayLiveFeed } from "../lib/relay";
import { RelayOff } from "./ActiveSessions";

export function ChatroomsPage({ baseRoute = "/chatrooms" }: { baseRoute?: string } = {}) {
	const navigate = useNavigate();
	const { room: roomParam } = useParams();
	const [searchParams] = useSearchParams();
	const { signingOut } = useSigningOut();
	const { pathname, search } = useLocation();
	const api = useApi();
	const { documents: documentsOn } = useDocumentsReachable();

	const dmParam = !roomParam ? searchParams.get("dm") : null;
	const hasUrlSelection = Boolean(roomParam || dmParam);

	const selectedThread = useMemo<ThreadSelection | null>(() => {
		if (roomParam) return { kind: "room", room: roomParam.replace(/^#/, "") };
		if (dmParam) return { kind: "dm", sessionId: dmParam };
		return null;
	}, [roomParam, dmParam]);

	// There is no shell here for an editor beside the room, so every document opens in Documents.
	const documents = useMemo<RoomDocumentsSetup | undefined>(() => {
		if (!documentsOn) return undefined;
		const room: RoomReturn | undefined =
			selectedThread?.kind === "room" ? { name: `#${selectedThread.room}`, address: `${pathname}${search}` } : undefined;
		const openFull = (id: string) => void navigate(`/workspace/documents/${id}`, room ? { state: { room } } : {});
		return {
			places: {
				server: serverAddress(api.url("")),
				open: openFull,
				openFull,
				showTrash: () => void navigate("/workspace/documents?trash=1"),
			},
		};
	}, [api, documentsOn, navigate, pathname, search, selectedThread]);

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
		cancelRoomQueries: true,
		tickOnlyWhenOn: true,
		roomUpdates: true,
	});

	if (availability === "loading") {
		return (
			<div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
				<div className="flex h-11 items-center border-b border-line bg-sidebar px-4">
					<h1 className="text-ui font-semibold text-ink">Chatrooms</h1>
				</div>
				<div className="p-6">
					<SkeletonLines lines={4} />
				</div>
			</div>
		);
	}

	if (availability === "error") {
		return (
			<Page className="pb-24">
				<PageTitle>Chatrooms</PageTitle>
				<ErrorState error={health.error} onRetry={() => void health.refetch()} />
			</Page>
		);
	}

	if (availability !== "on") {
		return (
			<Page className="pb-24">
				<PageTitle>Chatrooms</PageTitle>
				<RelayOff availability={availability} />
			</Page>
		);
	}

	return (
		<div className="flex h-full min-h-0 w-full flex-col overflow-hidden" data-chatrooms-page="">
			<Messenger
				sessions={sessions.data?.items ?? []}
				events={events.data?.items ?? []}
				now={now}
				selectedThread={selectedThread}
				hasUrlSelection={hasUrlSelection}
				onSelectThread={handleSelectThread}
				live={live}
				sessionsLoaded={sessionsLoaded}
				{...(documents ? { documents, documentsServer: documents.places.server } : {})}
			/>
		</div>
	);
}
