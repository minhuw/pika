import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, type CloudBotRecord, type PikaApi, useApi } from "../../lib/api";
import {
	hasCloudBotsFeature,
	isBotsCloudRequired,
	isRelayDisabled,
	RELAY_POLL_MS,
	RELAY_ROOMS_KEY,
	relayRoomKey,
	useHealth,
} from "../../lib/relay";
import type { LogicalProject, OnlineSession, RelayEvent, RelayRoom } from "../../lib/types";
import { threadPlace, useMessageDrafts } from "../../nodes/message-drafts";
import { useSigningOut } from "../Layout";
import {
	buildChatMessages,
	buildThreads,
	filterThreads,
	isActiveDmThread,
	isProjectRoomVisible,
	MAX_ROOM_MESSAGES,
	roomBotsOf,
	threadSelectionKey,
} from "./helpers";
import type { DmThread, RoomThread, ThreadSelection } from "./types";

export function useMessengerData({
	enabled = true,
	sessions,
	events,
	activeThread,
	hasUrlSelection,
	search,
	onCloseDeleteDialog,
	onClearSelection,
}: {
	enabled?: boolean;
	sessions: readonly OnlineSession[];
	events: readonly RelayEvent[];
	activeThread: ThreadSelection | null;
	hasUrlSelection: boolean;
	search: string;
	onCloseDeleteDialog: () => void;
	onClearSelection: () => void;
}) {
	const api = useApi();
	const queryClient = useQueryClient();
	const health = useHealth();
	const { signingOut } = useSigningOut();
	const drafts = useMessageDrafts();
	const [memberBusyId, setMemberBusyId] = useState<string | null>(null);
	const [botsUnavailableApi, setBotsUnavailableApi] = useState<PikaApi | null>(null);
	const botsCloudAllowed = health.data !== undefined ? hasCloudBotsFeature(health.data) : !health.isPending;
	const botsCloudUnavailable = botsUnavailableApi === api;

	const roomsQuery = useQuery({
		queryKey: RELAY_ROOMS_KEY,
		queryFn: () => api.relayRooms(),
		enabled: enabled && !signingOut,
		staleTime: 0,
		refetchInterval: (query) => (!enabled || signingOut || isRelayDisabled(query.state.error) ? false : RELAY_POLL_MS),
	});
	const rooms = roomsQuery.data?.items ?? [];

	const botsQuery = useQuery({
		queryKey: ["messenger", "bots"],
		queryFn: async (): Promise<CloudBotRecord[]> => {
			try {
				const res = await api.bots();
				return Array.isArray(res?.bots) ? res.bots : [];
			} catch (err) {
				if (isBotsCloudRequired(err)) {
					setBotsUnavailableApi(api);
				}
				return [];
			}
		},
		enabled: enabled && !signingOut && botsCloudAllowed && !botsCloudUnavailable,
		staleTime: 30_000,
		retry: false,
	});
	const bots = botsQuery.data ?? [];

	const projectsQuery = useQuery({
		queryKey: ["messenger", "projects"],
		queryFn: async (): Promise<LogicalProject[]> => {
			try {
				const res = await api.projects();
				return Array.isArray(res?.projects) ? res.projects : [];
			} catch {
				return [];
			}
		},
		enabled: enabled && !signingOut,
		staleTime: 30_000,
		retry: false,
	});
	const projects = projectsQuery.data ?? [];
	const projectsById = useMemo<ReadonlyMap<string, LogicalProject>>(() => new Map(projects.map((p) => [p.id, p])), [projects]);

	// Resolve deep-linked DM session from recorded sessions if it isn't online or in recent events.
	const requestedDmId = activeThread?.kind === "dm" ? activeThread.sessionId : null;
	const knownDmPeer = useMemo(() => {
		if (!requestedDmId) return false;
		if (sessions.some((s) => s.id === requestedDmId)) return true;
		return events.some(
			(ev) =>
				!ev.room &&
				!ev.to.sessionId.startsWith("#") &&
				(ev.to.sessionId === requestedDmId || (ev.from.kind === "session" && ev.from.sessionId === requestedDmId)),
		);
	}, [requestedDmId, sessions, events]);

	const dmSessionQuery = useQuery({
		queryKey: ["session", "dm", requestedDmId],
		queryFn: () => api.session(requestedDmId!),
		enabled: enabled && Boolean(requestedDmId) && !knownDmPeer && !signingOut,
		retry: false,
	});

	const selectedRoomHint = activeThread?.kind === "room" ? activeThread.room : undefined;
	const visibleRooms = useMemo(() => rooms.filter((r) => isProjectRoomVisible(r, selectedRoomHint)), [rooms, selectedRoomHint]);

	const threads = useMemo(
		() => buildThreads({ sessions, events, rooms: visibleRooms, allRooms: rooms, requestedDmId, dmSession: dmSessionQuery.data }),
		[sessions, events, visibleRooms, rooms, requestedDmId, dmSessionQuery.data],
	);

	const roomThreads = useMemo(() => threads.filter((item): item is RoomThread => item.kind === "room"), [threads]);
	const allDmThreads = useMemo(() => threads.filter((item): item is DmThread => item.kind === "dm"), [threads]);
	const activeDmThreads = useMemo(() => allDmThreads.filter((dm) => isActiveDmThread(dm, requestedDmId)), [allDmThreads, requestedDmId]);
	const restingThreads = useMemo(() => [...roomThreads, ...activeDmThreads], [roomThreads, activeDmThreads]);

	const searchMatchedThreads = useMemo(() => filterThreads(threads, search, projectsById), [threads, search, projectsById]);
	const roomMatches = useMemo(
		() => searchMatchedThreads.filter((item): item is RoomThread => item.kind === "room"),
		[searchMatchedThreads],
	);
	const dmMatches = useMemo(
		() => searchMatchedThreads.filter((item): item is DmThread => item.kind === "dm" && isActiveDmThread(item, requestedDmId)),
		[searchMatchedThreads, requestedDmId],
	);
	const idleOnlineMatches = useMemo(
		() =>
			search.trim()
				? searchMatchedThreads.filter((item): item is DmThread => item.kind === "dm" && !isActiveDmThread(item, requestedDmId))
				: [],
		[search, searchMatchedThreads, requestedDmId],
	);

	const visibleThreads = useMemo(() => [...roomMatches, ...dmMatches], [roomMatches, dmMatches]);

	const resolvedSelection = useMemo<ThreadSelection | null>(() => {
		if (activeThread) {
			if (activeThread.kind === "room") {
				if (hasUrlSelection || rooms.some((r) => r.name === activeThread.room)) return activeThread;
			} else if (threads.some((t) => t.kind === "dm" && t.sessionId === activeThread.sessionId)) {
				return activeThread;
			}
		}
		const first = visibleThreads[0] ?? restingThreads[0];
		if (!first) return null;
		return first.kind === "room" ? { kind: "room", room: first.room.name } : { kind: "dm", sessionId: first.sessionId };
	}, [activeThread, hasUrlSelection, rooms, threads, visibleThreads, restingThreads]);

	const activeRoomName = resolvedSelection?.kind === "room" ? resolvedSelection.room : null;
	const roomDetailQuery = useQuery({
		queryKey: relayRoomKey(activeRoomName ?? ""),
		queryFn: () => api.relayRoom(activeRoomName!, MAX_ROOM_MESSAGES),
		enabled: enabled && Boolean(activeRoomName) && !signingOut,
		staleTime: 0,
		refetchInterval: (query) =>
			!enabled ||
			signingOut ||
			!activeRoomName ||
			isRelayDisabled(query.state.error) ||
			(query.state.error instanceof ApiError && query.state.error.status === 404)
				? false
				: RELAY_POLL_MS,
	});

	const resolvedKey = threadSelectionKey(resolvedSelection);
	const resolvedKeyRef = useRef(resolvedKey);
	useLayoutEffect(() => {
		resolvedKeyRef.current = resolvedKey;
	}, [resolvedKey]);

	const activeRoom: RelayRoom | undefined = useMemo(() => {
		if (resolvedSelection?.kind !== "room") return undefined;
		return roomDetailQuery.data?.room ?? rooms.find((r) => r.name === resolvedSelection.room);
	}, [resolvedSelection, roomDetailQuery.data, rooms]);

	const activeDm: DmThread | undefined = useMemo(() => {
		if (resolvedSelection?.kind !== "dm") return undefined;
		return threads.find((t): t is DmThread => t.kind === "dm" && t.sessionId === resolvedSelection.sessionId);
	}, [resolvedSelection, threads]);

	const messages = useMemo(
		() => buildChatMessages({ selection: resolvedSelection, roomMessages: roomDetailQuery.data?.messages, events }),
		[resolvedSelection, roomDetailQuery.data, events],
	);
	const messagesById = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
	const roomBots = useMemo(() => roomBotsOf(messages, bots), [messages, bots]);

	const handleToggleRoomMember = async (roomName: string, sessionId: string, isMember: boolean) => {
		setMemberBusyId(sessionId);
		try {
			await api.setRelayRoomMember(roomName, { sessionId, action: isMember ? "remove" : "add" });
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY }),
				queryClient.invalidateQueries({ queryKey: relayRoomKey(roomName) }),
			]);
		} finally {
			setMemberBusyId((current) => (current === sessionId ? null : current));
		}
	};

	const handleToggleRepresentative = async (roomName: string, sessionId: string, isRep: boolean) => {
		setMemberBusyId(sessionId);
		try {
			await api.setRelayRoomMember(roomName, { sessionId, action: isRep ? "unrepresent" : "represent" });
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY }),
				queryClient.invalidateQueries({ queryKey: relayRoomKey(roomName) }),
			]);
		} finally {
			setMemberBusyId((current) => (current === sessionId ? null : current));
		}
	};

	const handleDeleteRoom = async (roomName: string) => {
		const targetKey = `room:${roomName}`;
		await api.deleteRelayRoom(roomName);
		// Another room can get the name later, with other members.
		drafts?.forget(threadPlace(targetKey));
		if (resolvedKeyRef.current === targetKey) {
			onCloseDeleteDialog();
		}
		queryClient.removeQueries({ queryKey: relayRoomKey(roomName) });
		// The room's memory went with it.
		for (const key of ["memory-notes", "memory-scopes"]) {
			void queryClient.invalidateQueries({ queryKey: [key] });
		}
		await queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY });
		if (resolvedKeyRef.current === targetKey) {
			onClearSelection();
		}
	};

	const onlineById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
	const canLinkSession = (sessionId: string): boolean => {
		const online = onlineById.get(sessionId);
		if (online) return online.recorded;
		if (dmSessionQuery.data?.id === sessionId) return true;
		if (activeRoom?.members.some((m) => m.sessionId === sessionId)) return true;
		return false;
	};

	const roomsError = roomsQuery.isError && !isRelayDisabled(roomsQuery.error) ? roomsQuery.error : null;
	const roomDetailIs404 = roomDetailQuery.error instanceof ApiError && roomDetailQuery.error.status === 404;
	const roomLoadError =
		resolvedSelection?.kind === "room" && roomDetailQuery.isError && !isRelayDisabled(roomDetailQuery.error) ? roomDetailQuery.error : null;
	const dmLoadError =
		resolvedSelection?.kind === "dm" &&
		dmSessionQuery.isError &&
		!(dmSessionQuery.error instanceof ApiError && dmSessionQuery.error.status === 404)
			? dmSessionQuery.error
			: null;

	const missingRoomName =
		resolvedSelection?.kind === "room" &&
		!activeRoom &&
		!roomsQuery.isPending &&
		!roomDetailQuery.isPending &&
		(!roomLoadError || roomDetailIs404)
			? resolvedSelection.room
			: null;

	return {
		roomsQuery,
		dmSessionQuery,
		roomDetailQuery,
		rooms,
		bots,
		roomBots,
		projects,
		projectsById,
		threads,
		restingThreads,
		searchMatchedThreads,
		roomMatches,
		dmMatches,
		idleOnlineMatches,
		visibleThreads,
		resolvedSelection,
		resolvedKey,
		resolvedKeyRef,
		activeRoom,
		activeDm,
		messages,
		messagesById,
		memberBusyId,
		canLinkSession,
		roomsError,
		roomLoadError,
		dmLoadError,
		missingRoomName,
		handleToggleRoomMember,
		handleToggleRepresentative,
		handleDeleteRoom,
	};
}
