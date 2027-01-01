/**
 * How far the owner has read each room, on this device only. The server has no read marker, so a room is unread when
 * its last message is newer than the `seq` stored here.
 */
import { useSyncExternalStore } from "react";
import { readLocal, storageKey, writeLocal } from "./storage";
import type { RelayRoom } from "./types";

type RoomId = Pick<RelayRoom, "name" | "createdAt">;

interface Stored {
	/** False until `begin` ran: a `mark` that comes first must not make every other room unread. */
	begun: boolean;
	seqs: Record<string, number>;
}

const PREFIX = "pika.roomReads:";
const listeners = new Set<() => void>();

/** A room name has no space, so everything before the first one is the name. */
const roomKey = (room: RoomId) => `${room.name} ${room.createdAt}`;

function parse(raw: string | null): Stored {
	if (raw !== null) {
		try {
			const value = JSON.parse(raw) as Partial<Stored> | null;
			if (value && typeof value.seqs === "object" && value.seqs !== null) return { begun: value.begun === true, seqs: value.seqs };
		} catch {
			// Not ours: the same as nothing stored, so the next `begin` starts over.
		}
	}
	return { begun: false, seqs: {} };
}

export class RoomReads {
	private readonly key: string;

	constructor(scope: string) {
		this.key = PREFIX + scope;
	}

	get(room: RoomId): number | undefined {
		return parse(readLocal(this.key)).seqs[roomKey(room)];
	}

	/** The first run on this device: everything there is now counts as read. */
	begin(rooms: readonly RelayRoom[]): void {
		const stored = parse(readLocal(this.key));
		if (stored.begun) return;
		const seqs = { ...stored.seqs };
		for (const room of rooms) seqs[roomKey(room)] = Math.max(seqs[roomKey(room)] ?? 0, room.lastMessage?.seq ?? 0);
		this.write({ begun: true, seqs });
	}

	/** Only rises. A deleted name can be used again, so the entry of the room that had it before goes. */
	mark(room: RoomId, seq: number): void {
		const stored = parse(readLocal(this.key));
		const key = roomKey(room);
		const known = stored.seqs[key];
		if (known !== undefined && seq <= known) return;
		const others = Object.entries(stored.seqs).filter(([other]) => !other.startsWith(`${room.name} `));
		this.write({ begun: stored.begun, seqs: { ...Object.fromEntries(others), [key]: seq } });
	}

	isUnread(room: RelayRoom): boolean {
		const last = room.lastMessage;
		if (!last || last.from.kind === "web") return false;
		const stored = parse(readLocal(this.key));
		if (!stored.begun) return false;
		const known = stored.seqs[roomKey(room)];
		return known === undefined || last.seq > known;
	}

	private write(next: Stored): void {
		writeLocal(this.key, JSON.stringify(next));
		for (const listener of [...listeners]) listener();
	}
}

function subscribe(listener: () => void): () => void {
	// The browser sends `storage` only to the other tabs; the key is null when the storage was cleared.
	const onStorage = (event: StorageEvent) => {
		if (event.key === null || event.key.includes(PREFIX)) listener();
	};
	listeners.add(listener);
	window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorage);
	};
}

/** The object of the present content, so that a change is a new object and everything that depends on it runs again. */
const present = new Map<string, { raw: string | null; reads: RoomReads }>();

function snapshot(scope: string): RoomReads {
	const raw = readLocal(PREFIX + scope);
	const key = storageKey(PREFIX + scope);
	const known = present.get(key);
	if (known && known.raw === raw) return known.reads;
	const reads = new RoomReads(scope);
	present.set(key, { raw, reads });
	return reads;
}

export function useRoomReads(scope: string): RoomReads {
	return useSyncExternalStore(subscribe, () => snapshot(scope));
}
