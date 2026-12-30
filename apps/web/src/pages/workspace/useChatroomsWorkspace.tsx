import { type MutableRefObject, useCallback, useMemo } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useSigningOut } from "../../components/Layout";
import {
	type MessengerController,
	MessengerCanvasView,
	MessengerSidebarView,
	type ThreadSelection,
	useMessengerController,
} from "../../components/Messenger";
import { cn, ErrorState, SkeletonLines } from "../../components/ui";
import { useRelayLiveFeed } from "../../lib/relay";
import { ShowSidebarButton, useTopBar } from "../../nodes/chrome/SidebarColumn";
import type { PageCommands } from "../../nodes/keys";
import { SidebarHeader } from "../../nodes/workspace/sidebarShared";
import { RelayOff } from "../ActiveSessions";

export interface ChatroomsWorkspaceController {
	availability: ReturnType<typeof useRelayLiveFeed>["availability"];
	healthError: unknown;
	retryHealth: () => void;
	messenger: MessengerController;
}

/**
 * Workbench Chatrooms domain controller powering the native recessed sidebar (`ChatroomsWorkbenchSidebar`)
 * and inset conversation canvas (`ChatroomsWorkbenchCanvas`). Pauses all relay polling while inactive.
 */
export function useChatroomsWorkspace({
	enabled,
	baseRoute = "/workspace/chatrooms",
}: {
	enabled: boolean;
	baseRoute?: string;
}): ChatroomsWorkspaceController {
	const navigate = useNavigate();
	const { room: roomParam } = useParams();
	const [searchParams] = useSearchParams();
	const { signingOut } = useSigningOut();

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

	const { health, sessions, events, availability, now } = useRelayLiveFeed({
		signingOut,
		enabled,
		cancelRoomQueries: true,
		tickOnlyWhenOn: true,
	});

	const messenger = useMessengerController({
		enabled: enabled && availability === "on",
		sessions: sessions.data?.items ?? [],
		events: events.data?.items ?? [],
		now,
		selectedThread,
		hasUrlSelection,
		onSelectThread: handleSelectThread,
	});

	return {
		availability,
		healthError: health.error,
		retryHealth: () => void health.refetch(),
		messenger,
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
	return (
		<MessengerSidebarView
			ctrl={ctrl.messenger}
			embeddedInShell
			commands={commands}
			onNavigate={onNavigate}
		/>
	);
}

export function ChatroomsWorkbenchCanvas({ ctrl }: { ctrl: ChatroomsWorkspaceController }) {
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

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page text-ink" data-chatrooms-page="" data-imessage="">
			<MessengerCanvasView ctrl={ctrl.messenger} embeddedInShell />
		</div>
	);
}
