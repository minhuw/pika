import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { RoomReads, useRoomReads } from "../src/lib/roomReads";
import type { RelayRoom, RelaySender } from "../src/lib/types";

const SCOPE = "https://pika.test/api/v1/";
const AGENT: RelaySender = { kind: "session", sessionId: "s-1", device: "mini" };
const WEB: RelaySender = { kind: "web" };

function room(name: string, seq: number | null, { from = AGENT, createdAt = "2026-12-01T09:00:00Z" } = {}): RelayRoom {
	return {
		name,
		createdAt,
		updatedAt: createdAt,
		messageCount: seq ?? 0,
		members: [],
		...(seq === null
			? {}
			: {
					lastMessage: {
						id: `m-${seq}`,
						seq,
						room: name,
						from,
						text: "x",
						mentions: [],
						notified: [],
						urgent: false,
						hops: 0,
						at: createdAt,
					},
				}),
	};
}

beforeEach(() => localStorage.clear());

describe("RoomReads", () => {
	it("counts everything as read on the first run, and only on the first", () => {
		const reads = new RoomReads(SCOPE);
		expect(reads.isUnread(room("ops", 7))).toBe(false);
		reads.begin([room("ops", 7), room("quiet", null)]);
		expect([reads.get(room("ops", 7)), reads.get(room("quiet", null))]).toEqual([7, 0]);
		expect(reads.isUnread(room("ops", 7))).toBe(false);

		expect(reads.isUnread(room("ops", 8))).toBe(true);
		reads.begin([room("ops", 8)]);
		expect(reads.isUnread(room("ops", 8))).toBe(true);
	});

	it("still begins when a room was marked before the list of rooms arrived", () => {
		const reads = new RoomReads(SCOPE);
		reads.mark(room("ops", 7), 9);
		reads.begin([room("ops", 7), room("infra", 3)]);
		expect(reads.get(room("ops", 7))).toBe(9);
		expect(reads.isUnread(room("infra", 3))).toBe(false);
	});

	it("shows a room that appears later as unread once somebody else has posted", () => {
		const reads = new RoomReads(SCOPE);
		reads.begin([]);
		expect(reads.isUnread(room("new", null))).toBe(false);
		expect(reads.isUnread(room("new", 1, { from: WEB }))).toBe(false);
		expect(reads.isUnread(room("new", 1))).toBe(true);
	});

	it("never shows an own message as unread", () => {
		const reads = new RoomReads(SCOPE);
		reads.begin([room("ops", 1)]);
		expect(reads.isUnread(room("ops", 5, { from: WEB }))).toBe(false);
	});

	it("only rises", () => {
		const reads = new RoomReads(SCOPE);
		reads.begin([room("ops", 5)]);
		reads.mark(room("ops", 5), 3);
		expect(reads.get(room("ops", 5))).toBe(5);
		reads.mark(room("ops", 5), 6);
		expect(reads.get(room("ops", 5))).toBe(6);
	});

	it("starts over for a room that was created again under an old name, and forgets the old one", () => {
		const reads = new RoomReads(SCOPE);
		const old = room("ops", 40);
		const again = room("ops", 1, { createdAt: "2026-12-20T09:00:00Z" });
		const neighbour = room("ops-2", 4);
		reads.begin([old, neighbour]);
		expect(reads.isUnread(again)).toBe(true);
		reads.mark(again, 1);
		expect(reads.isUnread(again)).toBe(false);
		expect(reads.get(old)).toBeUndefined();
		expect(reads.get(neighbour)).toBe(4);
	});

	it("keeps servers apart", () => {
		new RoomReads(SCOPE).begin([room("ops", 5)]);
		expect(new RoomReads("https://other.test/api/v1/").get(room("ops", 5))).toBeUndefined();
	});

	it("starts over when what is stored cannot be read", () => {
		new RoomReads(SCOPE).begin([room("ops", 5)]);
		localStorage.setItem(localStorage.key(0)!, "{broken");
		const reads = new RoomReads(SCOPE);
		expect(reads.isUnread(room("ops", 6))).toBe(false);
		reads.begin([room("ops", 6)]);
		expect(reads.get(room("ops", 6))).toBe(6);
	});
});

describe("useRoomReads", () => {
	it("gives a new object after a change, and the same one without", () => {
		const { result, rerender } = renderHook(() => useRoomReads(SCOPE));
		const first = result.current;
		rerender();
		expect(result.current).toBe(first);
		act(() => first.begin([room("ops", 5)]));
		const second = result.current;
		expect(second).not.toBe(first);
		act(() => second.mark(room("ops", 5), 4));
		expect(result.current).toBe(second);
	});

	it("follows what another tab reads", () => {
		const { result } = renderHook(() => useRoomReads(SCOPE));
		act(() => result.current.begin([room("ops", 5)]));
		expect(result.current.isUnread(room("ops", 6))).toBe(true);

		const before = result.current;
		const key = localStorage.key(0)!;
		const other = localStorage.getItem(key)!.replace(/:5\b/, ":6");
		localStorage.setItem(key, other);
		act(() => void window.dispatchEvent(new StorageEvent("storage", { key, newValue: other })));
		expect(result.current).not.toBe(before);
		expect(result.current.isUnread(room("ops", 6))).toBe(false);
	});
});
