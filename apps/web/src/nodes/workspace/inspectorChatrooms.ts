import { useContext, useEffect, useMemo, useState } from "react";
import { senderName } from "../../components/messenger/helpers";
import { ApiContext } from "../../lib/api";
import { plainLine } from "../../lib/relay";
import type { RelayRoom } from "../../lib/types";
import type { AgentChatroomSummary } from "./hud/types";

/**
 * Normalizes a canonical `projectKey` or `memory_scopes.key` (`repo:https://github.com/org/repo.git`
 * vs `repo:github.com/org/repo`) so Inspector matching stays tolerant across node/server formats.
 */
export function normalizeProjectMatchKey(raw: string | undefined): string {
	if (!raw) return "";
	let s = raw.trim().toLowerCase();
	if (s.startsWith("repo:")) s = s.slice(5);
	s = s
		.replace(/^https?:\/\//, "")
		.replace(/^ssh:\/\//, "")
		.replace(/\.git$/, "")
		.replace(/\/+$/, "");
	return s;
}

function normalizeRoomKey(name: string): string {
	return name.trim().replace(/^#/, "").toLowerCase();
}

function parseIsoMs(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : undefined;
}

function roomToSummary(room: RelayRoom, sessionId: string | undefined): AgentChatroomSummary {
	const lastSender = room.lastMessage ? senderName(room.lastMessage.from) : undefined;
	const lastPreview = room.lastMessage ? plainLine(room.lastMessage.text) : undefined;
	const lastAt = parseIsoMs(room.lastMessage?.at ?? room.updatedAt);
	const isRep = Boolean(sessionId && room.representative === sessionId);
	return {
		room: room.name,
		unread: 0,
		peerCount: room.members.length,
		...(isRep ? { isRep: true } : {}),
		...(lastSender ? { lastSender } : {}),
		...(lastPreview ? { lastPreview } : {}),
		...(lastAt !== undefined ? { lastAt } : {}),
	};
}

/**
 * Lazily loads active Relay chatrooms from `GET /api/v1/relay/rooms` while the floating
 * Inspector is open, merging them with the daemon's real-time `telemetry.chatrooms` so
 * chatrooms remain visible even for hibernated, fresh, or not-yet-joined sessions.
 */
export function useInspectorChatrooms(opts: {
	enabled: boolean;
	telemetryChatrooms?: readonly AgentChatroomSummary[];
	sessionId?: string;
	projectKey?: string;
	/** Skip server fetch when deterministic chatrooms were explicitly injected via props. */
	disableFetch?: boolean;
}): {
	loading: boolean;
	chatrooms: readonly AgentChatroomSummary[];
} {
	const api = useContext(ApiContext);
	const [loading, setLoading] = useState(false);
	const [serverRooms, setServerRooms] = useState<readonly RelayRoom[]>([]);

	useEffect(() => {
		if (!opts.enabled || !api || opts.disableFetch) return;
		let cancelled = false;
		setLoading(true);
		void api
			.relayRooms()
			.then((res) => {
				if (cancelled) return;
				setServerRooms((res.items ?? []).filter((r) => !r.archivedAt));
			})
			.catch(() => {
				// Ignore transient/offline relay errors in the optional floating Inspector.
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [opts.enabled, api, opts.disableFetch]);

	const chatrooms = useMemo<readonly AgentChatroomSummary[]>(() => {
		const live = opts.telemetryChatrooms ?? [];
		if (opts.disableFetch || serverRooms.length === 0) return live;

		const serverByKey = new Map<string, RelayRoom>();
		for (const r of serverRooms) serverByKey.set(normalizeRoomKey(r.name), r);

		const merged: Array<{ summary: AgentChatroomSummary; rank: number; lastAt: number }> = [];
		const seen = new Set<string>();
		const normProject = normalizeProjectMatchKey(opts.projectKey);

		for (const item of live) {
			const key = normalizeRoomKey(item.room);
			if (!key || seen.has(key)) continue;
			seen.add(key);
			const srv = serverByKey.get(key);
			const srvSummary = srv ? roomToSummary(srv, opts.sessionId) : undefined;
			const summary: AgentChatroomSummary = {
				room: item.room,
				unread: item.unread,
				peerCount: srvSummary ? Math.max(item.peerCount, srvSummary.peerCount) : item.peerCount,
				...(item.isRep || srvSummary?.isRep ? { isRep: true } : {}),
				...(item.lastSender || srvSummary?.lastSender ? { lastSender: item.lastSender ?? srvSummary?.lastSender } : {}),
				...(item.lastPreview || srvSummary?.lastPreview ? { lastPreview: item.lastPreview ?? srvSummary?.lastPreview } : {}),
				...(item.lastAt !== undefined || srvSummary?.lastAt !== undefined ? { lastAt: item.lastAt ?? srvSummary?.lastAt } : {}),
			};
			merged.push({
				summary,
				rank: item.unread > 0 ? 4 : 3,
				lastAt: summary.lastAt ?? 0,
			});
		}

		for (const room of serverRooms) {
			const key = normalizeRoomKey(room.name);
			if (!key || seen.has(key)) continue;
			seen.add(key);
			const isMember = Boolean(opts.sessionId && room.members.some((m) => m.sessionId === opts.sessionId));
			const isProjectMatch = Boolean(normProject && room.projectKey && normalizeProjectMatchKey(room.projectKey) === normProject);
			const summary = roomToSummary(room, opts.sessionId);
			merged.push({
				summary,
				rank: isMember ? 3 : isProjectMatch ? 2 : 1,
				lastAt: summary.lastAt ?? 0,
			});
		}

		merged.sort((a, b) => b.rank - a.rank || b.lastAt - a.lastAt || a.summary.room.localeCompare(b.summary.room));
		return merged.map((m) => m.summary);
	}, [opts.telemetryChatrooms, opts.disableFetch, serverRooms, opts.sessionId, opts.projectKey]);

	return { loading, chatrooms };
}
