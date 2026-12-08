import { credentialsRegistry } from "../credentials.ts";
import { omitUndefined, unrefTimer } from "../util.ts";
import { relayHttpFetch } from "./connection.ts";
import { hasMode } from "./modes.ts";
import { roomsHaveCwd, sameCwdPeersFromRooms, sameCwdPeersFromSessions } from "./peers.ts";
import { headerField, type OnlineSession, type RelayRoom, type RelayRoomDetail, type RoomFrame, timing } from "./protocol.ts";
import { representativeLabel, roleStatus } from "./roles.ts";
import { blocked, errorText, guard, isMember, type RelayState, represented, ROLE_STATUS, roomKey, ROOMS_STATUS, selfPeer, SWARM } from "./state.ts";

export type RoomManager = ReturnType<typeof createRoomManager>;

const cleanRoom = (room: string): string => room.trim().replace(/^#/, "");

export function createRoomManager(state: RelayState) {
	async function relayFetch<T>(path: string, init?: RequestInit): Promise<T> {
		const current = credentialsRegistry().current;
		const reason = blocked(state);
		if (reason || !current) throw new Error(`relay is offline in this session: ${reason ?? "no credentials"}`);
		return relayHttpFetch<T>({ url: current.url, token: current.token, path, init });
	}

	const fetchItems = async <T>(path: string): Promise<T[]> => {
		const { items } = await relayFetch<{ items?: unknown }>(path);
		return Array.isArray(items) ? (items as T[]) : [];
	};

	async function onlineSessions(): Promise<OnlineSession[]> {
		const items = await fetchItems<OnlineSession>("/api/relay/v1/sessions");
		const self = selfPeer(state);
		if (self) {
			state.peers = sameCwdPeersFromSessions(items, self);
			if (state.peerSource !== "frames") state.peerSource = "sessions";
		}
		return items;
	}

	const relayRooms = (): Promise<RelayRoom[]> => fetchItems<RelayRoom>("/api/relay/v1/rooms");

	function roomDetail(room: string, limit = 50, after = 0): Promise<RelayRoomDetail> {
		const params = new URLSearchParams({ limit: String(limit), ...(after > 0 ? { after: String(after) } : {}) });
		return relayFetch<RelayRoomDetail>(`/api/relay/v1/rooms/${encodeURIComponent(cleanRoom(room))}?${params}`);
	}

	function updateRoomMembership(room: string, action: "join" | "leave" | "represent" | "unrepresent", topic?: string): Promise<RelayRoomDetail> {
		return relayFetch<RelayRoomDetail>("/api/relay/v1/rooms", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(omitUndefined({ room: cleanRoom(room), sessionId: state.sessionId!, action, topic: topic || undefined })),
		});
	}

	const setStatus = (key: string, value: string | undefined, prev: string | undefined): string | undefined => {
		if (value === prev) return prev;
		guard(() => state.ctx?.ui.setStatus(key, value));
		return value;
	};

	function showRoomStatuses(): void {
		const names = [...(state.rooms?.keys() ?? [])].map(headerField).sort();
		state.roomsShown = setStatus(ROOMS_STATUS, names.length ? names.map((n) => `#${n}`).join(" ") : undefined, state.roomsShown);
		state.roleShown = setStatus(ROLE_STATUS, roleStatus(state.rooms, state.sessionId), state.roleShown);
	}

	function syncPeersFromRooms(): void {
		const self = selfPeer(state);
		if (state.peerSource === "frames" || !state.rooms || !self) return;
		if (!roomsHaveCwd(state.rooms) && state.peerSource !== "rooms") return;
		state.peers = sameCwdPeersFromRooms(state.rooms, self);
		state.peerSource = "rooms";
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
		if (!state.started || state.leaving || hasMode(state.sessionId, SWARM) || !represented(state).length) {
			clearTimeout(state.unrepresentTimer);
			state.unrepresentTimer = undefined;
			return;
		}
		if (state.unrepresentTimer) return;
		state.unrepresentTimer = unrefTimer(setTimeout(() => guard(() => {
			state.unrepresentTimer = undefined;
			if (!state.started || state.leaving || hasMode(state.sessionId, SWARM)) return;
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
