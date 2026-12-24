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
import { ErrorState, SkeletonLines } from "../../components/ui";
import { useRelayLiveFeed } from "../../lib/relay";
import { BAR_BUTTON, SidebarGlyph } from "../../nodes/chrome/Chrome";
import { tip } from "../../nodes/chrome/Tooltips";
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
	darwinDesktop = false,
	onCollapse,
	commands,
}: {
	ctrl: ChatroomsWorkspaceController;
	darwinDesktop?: boolean;
	onCollapse?: () => void;
	commands?: MutableRefObject<PageCommands>;
}) {
	if (ctrl.availability !== "on") {
		return (
			<div className="flex min-h-0 flex-1 flex-col select-none" data-chatrooms-sidebar="">
				<SidebarHeader
					darwinDesktop={darwinDesktop}
					headerAttr="data-chatrooms-header"
					left={<h1 className="truncate text-[14px] font-semibold tracking-[-0.015em] text-ink">Chatrooms</h1>}
					onCollapse={onCollapse}
				/>
				<div className="px-3 py-4 text-[12px] text-subtle">
					{ctrl.availability === "loading" ? "Loading chatrooms…" : "Relay is unavailable."}
				</div>
			</div>
		);
	}
	return (
		<MessengerSidebarView
			ctrl={ctrl.messenger}
			embeddedInShell
			darwinDesktop={darwinDesktop}
			onCollapse={onCollapse}
			commands={commands}
		/>
	);
}

export function ChatroomsWorkbenchCanvas({
	ctrl,
	sidebarOpen,
	onToggleSidebar,
	darwinDesktop = false,
}: {
	ctrl: ChatroomsWorkspaceController;
	sidebarOpen?: boolean;
	onToggleSidebar?: () => void;
	darwinDesktop?: boolean;
}) {
	const fallbackBar =
		sidebarOpen === false && onToggleSidebar ? (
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
		) : null;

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
			<MessengerCanvasView
				ctrl={ctrl.messenger}
				embeddedInShell
				{...(sidebarOpen !== undefined ? { sidebarOpen } : {})}
				{...(onToggleSidebar ? { onToggleSidebar } : {})}
				darwinDesktop={darwinDesktop}
			/>
		</div>
	);
}
