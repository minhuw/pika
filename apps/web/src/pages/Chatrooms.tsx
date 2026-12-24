import { useCallback, useMemo } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useSigningOut } from "../components/Layout";
import { Messenger, type ThreadSelection } from "../components/Messenger";
import { ErrorState, Page, PageTitle, SkeletonLines } from "../components/ui";
import { useRelayLiveFeed } from "../lib/relay";
import { RelayOff } from "./ActiveSessions";

export function ChatroomsPage({ baseRoute = "/chatrooms" }: { baseRoute?: string } = {}) {
	const navigate = useNavigate();
	const { room: roomParam } = useParams();
	const [searchParams] = useSearchParams();
	const { signingOut } = useSigningOut();

	const dmParam = !roomParam ? searchParams.get("dm") : null;
	const hasUrlSelection = Boolean(roomParam || dmParam);

	const selectedThread = useMemo<ThreadSelection | null>(() => {
		if (roomParam) return { kind: "room", room: roomParam.replace(/^#/, "") };
		if (dmParam) return { kind: "dm", sessionId: dmParam };
		return null;
	}, [roomParam, dmParam]);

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

	const { health, sessions, events, availability, now } = useRelayLiveFeed({
		signingOut,
		cancelRoomQueries: true,
		tickOnlyWhenOn: true,
	});

	if (availability === "loading") {
		return (
			<div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
				<div className="flex h-11 items-center border-b border-line bg-sidebar px-4">
					<h1 className="text-[14px] font-semibold tracking-[-0.015em] text-ink">Chatrooms</h1>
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
			/>
		</div>
	);
}
