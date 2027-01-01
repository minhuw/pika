import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, type CloudBotRecord, type PikaApi, useApi } from "../../lib/api";
import {
	hasCloudBotsFeature,
	isBotsCloudRequired,
	isRelayDisabled,
	RELAY_LIVE_POLL_MS,
	RELAY_POLL_MS,
	RELAY_ROOMS_KEY,
	relayRoomKey,
	useHealth,
} from "../../lib/relay";
import type { LogicalProject, OnlineSession, RelayEvent, RelayRoom, RelayRoomMessage } from "../../lib/types";
import { threadPlace, useMessageDrafts } from "../../nodes/message-drafts";
import { useSigningOut } from "../Layout";
import {
	buildChatMessages,
	buildThreads,
	filterThreads,
	isActiveDmThread,
	isProjectRoomVisible,
	MAX_ROOM_MESSAGES,
	mergeRoomMessages,
	roomBotsOf,
	threadSelectionKey,
} from "./helpers";
import type { DmThread, RoomThread, ThreadSelection } from "./types";

function overlayPresence(room: RelayRoom, online: ReadonlyMap<string, OnlineSession>): RelayRoom {
	return {
		...room,
		members: room.members.map((member) => {
			const session = online.get(member.sessionId);
			return { ...member, state: session?.state ?? "offline", online: Boolean(session) };
		}),
	};
}

export function useMessengerData({
	enabled = true,
	sessions,
	events,
	activeThread,
	hasUrlSelection,
	search,
	onCloseDeleteDialog,
	onClearSelection,
	live = false,
	sessionsLoaded = true,
}: {
	enabled?: boolean;
	sessions: readonly OnlineSession[];
	events: readonly RelayEvent[];
	activeThread: ThreadSelection | null;
	hasUrlSelection: boolean;
	search: string;
	onCloseDeleteDialog: () => void;
	onClearSelection: () => void;
	live?: boolean;
	sessionsLoaded?: boolean;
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

	const pollMs = live ? RELAY_LIVE_POLL_MS : RELAY_POLL_MS;
	const roomsQuery = useQuery({
		queryKey: RELAY_ROOMS_KEY,
		queryFn: () => api.relayRooms(),
		enabled: enabled && !signingOut,
		staleTime: 0,
		refetchInterval: (query) => (!enabled || signingOut || isRelayDisabled(query.state.error) ? false : pollMs),
	});
	const overlaySessions = live && sessionsLoaded;
	const rooms = useMemo(() => {
		const items = roomsQuery.data?.items ?? [];
		if (!overlaySessions) return items;
		const online = new Map(sessions.map((session) => [session.id, session]));
		return items.map((room) => overlayPresence(room, online));
	}, [roomsQuery.data, overlaySessions, sessions]);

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
				: pollMs,
	});
	const roomDetailIs404 = roomDetailQuery.error instanceof ApiError && roomDetailQuery.error.status === 404;
	const newestRoomPage = roomDetailIs404 ? undefined : roomDetailQuery.data;
	const newestRoomId = newestRoomPage?.room.name === activeRoomName ? newestRoomPage.room.createdAt : undefined;
	interface RoomHistoryState {
		room: string;
		createdAt: string | undefined;
		messages: RoomRelayMessages;
		nextBefore?: number;
		hasMore: boolean;
		loading: boolean;
		error: unknown;
	}
	type RoomRelayMessages = RelayRoomMessage[];
	const [roomHistory, setRoomHistory] = useState<RoomHistoryState | null>(null);
	const loadOlderSeqRef = useRef(0);
	const loadOlderInFlightRef = useRef<number | null>(null);
	const activeRoomRef = useRef(activeRoomName);
	activeRoomRef.current = activeRoomName;
	const newestRoomIdRef = useRef(newestRoomId);
	newestRoomIdRef.current = newestRoomId;
	const newestMessagesRef = useRef<RoomRelayMessages>(newestRoomPage?.messages ?? []);
	newestMessagesRef.current = newestRoomPage?.messages ?? [];
	const historyIsStale =
		roomHistory !== null &&
		(!newestRoomPage ||
			roomHistory.room !== activeRoomName ||
			roomHistory.createdAt !== newestRoomPage.room.createdAt ||
			(newestRoomPage.messages.length > 0 &&
				roomHistory.messages.length > 0 &&
				newestRoomPage.messages[0]!.seq > roomHistory.messages[roomHistory.messages.length - 1]!.seq + 1) ||
			(newestRoomPage.messages.length === 0 && roomHistory.messages.length > 0));
	useLayoutEffect(() => {
		if (!historyIsStale) return;
		loadOlderSeqRef.current += 1;
		loadOlderInFlightRef.current = null;
		setRoomHistory(null);
	}, [historyIsStale]);
	useLayoutEffect(() => {
		if (!newestRoomPage || historyIsStale) return;
		const incoming = newestRoomPage.messages;
		setRoomHistory((current) => {
			if (!current || current.room !== activeRoomName || current.createdAt !== newestRoomPage.room.createdAt) return current;
			if (incoming.length === 0) return current;
			const stateMin = current.messages[0]?.seq ?? Number.POSITIVE_INFINITY;
			const stateMax = current.messages[current.messages.length - 1]?.seq ?? Number.NEGATIVE_INFINITY;
			if (incoming[0]!.seq >= stateMin && incoming[incoming.length - 1]!.seq <= stateMax) return current;
			return { ...current, messages: mergeRoomMessages(current.messages, incoming) };
		});
	}, [activeRoomName, newestRoomPage, historyIsStale]);
	const joinedHistory = historyIsStale ? null : roomHistory;
	const roomPageMessages = useMemo(
		() => mergeRoomMessages(joinedHistory?.messages ?? [], newestRoomPage?.messages ?? []),
		[joinedHistory?.messages, newestRoomPage?.messages],
	);
	const hasOlderRoom = joinedHistory ? joinedHistory.hasMore : Boolean(newestRoomPage?.hasMore);
	const nextBeforeCursor = joinedHistory ? joinedHistory.nextBefore : newestRoomPage?.nextBefore;
	const nextBeforeCursorRef = useRef<number | undefined>(nextBeforeCursor);
	nextBeforeCursorRef.current = nextBeforeCursor;
	const loadingOlderRoom = Boolean(joinedHistory?.loading);
	const olderRoomError = joinedHistory?.error ?? null;
	const loadOlderRoom = useCallback(async () => {
		const room = activeRoomName;
		const createdAt = newestRoomId;
		const cursor = nextBeforeCursor;
		if (!room || !hasOlderRoom || cursor === undefined || loadOlderInFlightRef.current !== null) return;
		const token = ++loadOlderSeqRef.current;
		loadOlderInFlightRef.current = token;
		const initialMessages = newestMessagesRef.current;
		setRoomHistory((current) => {
			if (current && current.room === room && current.createdAt === createdAt && current.nextBefore === cursor) {
				return { ...current, loading: true, error: null };
			}
			return { room, createdAt, messages: initialMessages, nextBefore: cursor, hasMore: true, loading: true, error: null };
		});
		try {
			const page = await api.relayRoom(room, MAX_ROOM_MESSAGES, undefined, cursor);
			if (
				loadOlderSeqRef.current !== token ||
				activeRoomRef.current !== room ||
				newestRoomIdRef.current !== createdAt ||
				nextBeforeCursorRef.current !== cursor
			) {
				return;
			}
			setRoomHistory((current) => {
				if (!current || current.room !== room || current.createdAt !== createdAt || current.nextBefore !== cursor) return current;
				return {
					...current,
					messages: mergeRoomMessages(current.messages, page.messages),
					nextBefore: page.nextBefore,
					hasMore: Boolean(page.hasMore),
					loading: false,
				};
			});
		} catch (error) {
			if (
				loadOlderSeqRef.current !== token ||
				activeRoomRef.current !== room ||
				newestRoomIdRef.current !== createdAt ||
				nextBeforeCursorRef.current !== cursor
			) {
				return;
			}
			setRoomHistory((current) =>
				current && current.room === room && current.createdAt === createdAt && current.nextBefore === cursor
					? { ...current, loading: false, error }
					: current,
			);
		} finally {
			if (loadOlderInFlightRef.current === token) loadOlderInFlightRef.current = null;
		}
	}, [activeRoomName, api, hasOlderRoom, newestRoomId, nextBeforeCursor]);

	const resolvedKey = threadSelectionKey(resolvedSelection);
	const resolvedKeyRef = useRef(resolvedKey);
	useLayoutEffect(() => {
		resolvedKeyRef.current = resolvedKey;
	}, [resolvedKey]);

	const activeRoom: RelayRoom | undefined = useMemo(() => {
		if (resolvedSelection?.kind !== "room" || roomDetailIs404) return undefined;
		const room = roomDetailQuery.data?.room ?? rooms.find((r) => r.name === resolvedSelection.room);
		if (!room || !overlaySessions) return room;
		return overlayPresence(room, new Map(sessions.map((session) => [session.id, session])));
	}, [resolvedSelection, roomDetailIs404, roomDetailQuery.data, rooms, overlaySessions, sessions]);

	const activeDm: DmThread | undefined = useMemo(() => {
		if (resolvedSelection?.kind !== "dm") return undefined;
		return threads.find((t): t is DmThread => t.kind === "dm" && t.sessionId === resolvedSelection.sessionId);
	}, [resolvedSelection, threads]);

	const messages = useMemo(
		() => buildChatMessages({ selection: resolvedSelection, roomMessages: roomPageMessages, events }),
		[resolvedSelection, roomPageMessages, events],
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
		loadOlderSeqRef.current += 1;
		loadOlderInFlightRef.current = null;
		setRoomHistory((current) => (current?.room === roomName ? null : current));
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
	const roomLoadError =
		resolvedSelection?.kind === "room"
			? olderRoomError && !isRelayDisabled(olderRoomError)
				? olderRoomError
				: roomDetailQuery.isError && !roomDetailIs404 && !isRelayDisabled(roomDetailQuery.error)
					? roomDetailQuery.error
					: null
			: null;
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
		loadOlderRoom,
		hasOlderRoom,
		loadingOlderRoom,
		olderRoomError,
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
