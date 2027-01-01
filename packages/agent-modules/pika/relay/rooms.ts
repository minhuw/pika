import { omitUndefined, unrefTimer } from "../util.ts";
import { relayHttpFetch } from "./connection.ts";
import { hasMode } from "./modes.ts";
import { sameCwdPeersFromRooms, sameCwdPeersFromSessions } from "./peers.ts";
import { headerField, type OnlineSession, type RelayRoom, type RelayRoomDetail, type RoomFrame, timing } from "./protocol.ts";
import { representativeLabel, roleStatus } from "./roles.ts";
import { blocked, errorText, guard, isMember, learnHandle, ownHandle, type RelayState, represented, ROLE_STATUS, roomKey, ROOMS_STATUS, selfPeer, SWARM } from "./state.ts";

export type RoomManager = ReturnType<typeof createRoomManager>;

const cleanRoom = (room: string): string => {
	const name = room.trim().replace(/^#/, "");
	if (name === "." || name === "..") throw new Error("room names `.` and `..` are not allowed");
	return name;
};

export function createRoomManager(state: RelayState) {
	async function relayFetch<T>(path: string, options: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown } = {}): Promise<T> {
		const reason = blocked(state);
		const bridge = state.host.daemon?.relay;
		if (reason || !bridge) throw new Error(`relay is offline in this session: ${reason ?? "no relay IPC bridge"}`);
		return relayHttpFetch<T>(bridge, { path, ...options });
	}

	const fetchItems = async <T>(path: string, label: string): Promise<T[]> => {
		const payload = await relayFetch<unknown>(path);
		const items =
			payload && typeof payload === "object" && !Array.isArray(payload)
				? (payload as { items?: unknown }).items
				: undefined;
		const validItem = (item: unknown): boolean => {
			if (!item || typeof item !== "object" || Array.isArray(item)) return false;
			const rec = item as Record<string, unknown>;
			return label === "room"
				? typeof rec.name === "string" && Array.isArray(rec.members)
				: typeof rec.id === "string" && typeof rec.device === "string";
		};
		if (!Array.isArray(items) || !items.every(validItem)) {
			throw new Error(`the pika server returned a malformed ${label} list`);
		}
		return items as T[];
	};

	function learnMembers(room: RelayRoom): void {
		if (Array.isArray(room?.members)) for (const member of room.members) learnHandle(state, member.sessionId, member.handle);
	}

	async function onlineSessions(): Promise<OnlineSession[]> {
		const items = await fetchItems<OnlineSession>("/api/node/relay/sessions", "session");
		for (const session of items) learnHandle(state, session.id, session.handle);
		const self = selfPeer(state);
		if (self) state.peers = sameCwdPeersFromSessions(items, self);
		return items;
	}

	async function relayRooms(): Promise<RelayRoom[]> {
		const items = await fetchItems<RelayRoom>("/api/node/relay/rooms", "room");
		items.forEach(learnMembers);
		return items;
	}

	async function roomDetail(room: string, limit = 50, after = 0, before?: number): Promise<RelayRoomDetail> {
		if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
			throw new Error("relay_room (history) limit must be an integer from 1 to 200");
		}
		if (before !== undefined && (!Number.isInteger(before) || before < 0)) {
			throw new Error("relay_room (history) before must be a non-negative integer");
		}
		const params = new URLSearchParams({
			limit: String(limit),
			...(after > 0 ? { after: String(after) } : {}),
			...(before !== undefined ? { before: String(before) } : {}),
		});
		const detail = await relayFetch<unknown>(`/api/node/relay/rooms/${encodeURIComponent(cleanRoom(room))}?${params}`);
		const record = detail && typeof detail === "object" && !Array.isArray(detail) ? (detail as Record<string, unknown>) : undefined;
		if (!record || !record.room || typeof record.room !== "object" || Array.isArray(record.room) || !Array.isArray(record.messages)) {
			throw new Error("the pika server returned a malformed room history response");
		}
		const typed = detail as RelayRoomDetail;
		learnMembers(typed.room);
		return typed;
	}

	async function updateRoomMembership(room: string, action: "join" | "leave" | "represent" | "unrepresent", topic?: string): Promise<RelayRoomDetail> {
		const detail = await relayFetch<RelayRoomDetail>("/api/node/relay/rooms", {
			method: "POST",
			body: omitUndefined({ room: cleanRoom(room), sessionId: state.sessionId!, action, topic: topic || undefined }),
		});
		learnMembers(detail.room);
		return detail;
	}

	const setStatus = (key: string, value: string | undefined, prev: string | undefined): string | undefined => {
		if (value === prev) return prev;
		guard(() => state.ctx?.ui.setStatus(key, value));
		return value;
	};

	function showRoomStatuses(): void {
		const names = [...(state.rooms?.keys() ?? [])].map(headerField).sort();
		const handle = ownHandle(state);
		const joined = names.length ? [...(handle ? [handle] : []), ...names.map((n) => `#${n}`)].join(" ") : undefined;
		state.roomsShown = setStatus(ROOMS_STATUS, joined, state.roomsShown);
		state.roleShown = setStatus(ROLE_STATUS, roleStatus(state.rooms, state.sessionId), state.roleShown);
	}

	function syncPeersFromRooms(): void {
		const self = selfPeer(state);
		if (!state.rooms || !self) return;
		state.peers = sameCwdPeersFromRooms(state.rooms, self);
	}

	function learnRooms(items: RelayRoom[]): void {
		state.roomsGeneration++;
		state.rooms = new Map(items.filter((room) => isMember(state, room)).map((room) => [room.name, room]));
		syncPeersFromRooms();
		showRoomStatuses();
		checkRepresentation();
	}

	function learnRoom(room: RelayRoom): void {
		if (!state.started) return;
		if (state.rooms) {
			if (isMember(state, room)) state.rooms.set(room.name, room);
			else state.rooms.delete(room.name);
			syncPeersFromRooms();
			showRoomStatuses();
		}
		refreshRooms();
	}

	function refreshRooms(): void {
		const generation = ++state.roomsGeneration;
		const id = state.sessionId;
		relayRooms().then((items) => guard(() => { if (generation === state.roomsGeneration && state.started && state.sessionId === id) learnRooms(items); }), () => undefined);
	}

	function roomChanged(frame: RoomFrame): void {
		const name = roomKey(frame.room);
		const known = state.rooms?.get(name);
		if (state.rooms && known) {
			const rep = typeof frame.representative === "string" && frame.representative ? frame.representative : undefined;
			state.rooms.set(name, omitUndefined({ ...known, representative: rep }));
			showRoomStatuses();
			checkRepresentation();
		}
		refreshRooms();
	}

	/** Drops representation after `modesGraceMs` without swarm mode so shutdown cancels it before firing. */
	function checkRepresentation(): void {
		if (!state.started || state.leaving || hasMode(state.host, state.sessionId, SWARM) || !represented(state).length) {
			clearTimeout(state.unrepresentTimer);
			state.unrepresentTimer = undefined;
			return;
		}
		if (state.unrepresentTimer) return;
		state.unrepresentTimer = unrefTimer(setTimeout(() => guard(() => {
			state.unrepresentTimer = undefined;
			if (!state.started || state.leaving || hasMode(state.host, state.sessionId, SWARM)) return;
			void stopRepresenting().then(({ done, failed }) => guard(() => {
				if (!state.ctx?.hasUI) return;
				if (done.length) state.ctx.ui.notify(`Swarm mode is off, so this session no longer represents you in ${done.join(", ")}.`, "info");
				if (failed.length) state.ctx.ui.notify(`Swarm mode is off, but this session could not stop representing you in ${failed.join("; ")}.`, "error");
			}));
		}), timing.modesGraceMs));
	}

	const onModes = (id: string) => { if (id === state.sessionId) guard(checkRepresentation); };

	async function stopRepresenting(): Promise<{ done: string[]; failed: string[] }> {
		const names = represented(state);
		const done: string[] = [];
		const failed: string[] = [];
		(await Promise.allSettled(names.map((name) => updateRoomMembership(name, "unrepresent")))).forEach((result, i) => {
			const name = `#${headerField(names[i])}`;
			if (result.status === "rejected") failed.push(`${name}: ${errorText(result.reason)}`);
			else { done.push(name); guard(() => learnRoom(result.value.room)); }
		});
		return { done, failed };
	}

	function roleLines(): string[] {
		if (!state.rooms) return [];
		const mine = represented(state).map((name) => `#${headerField(name)}`);
		return [
			...(mine.length ? [`This session represents you in ${mine.join(", ")}.`] : []),
			...[...state.rooms.values()]
				.filter((room) => room.representative && room.representative !== state.sessionId)
				.map((room) => `#${headerField(room.name)} is represented by ${representativeLabel(room)}.`),
		];
	}

	return {
		onlineSessions, relayRooms, roomDetail, updateRoomMembership, showRoomStatuses, learnRooms, learnRoom,
		refreshRooms, roomChanged, checkRepresentation, onModes, stopRepresenting, roleLines,
	};
}
