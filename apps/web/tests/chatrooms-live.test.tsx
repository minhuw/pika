import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_POLL_MS } from "../src/lib/relay";
import type { RelayRoomMember, RelayRoomMessage } from "../src/lib/types";
import type { WebSocketLike } from "../src/nodes/socket";
import { iso, onlineSession } from "./support/fixtures";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { installMatchMedia } from "./support/media";
import { createDeferred } from "./support/workspace";

const ROOM = "ops";
const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const reqUrl = (input: RequestInfo | URL) => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
const roomMessage = (seq: number, text: string, id = `m-${seq}`): RelayRoomMessage => ({
	id,
	seq,
	room: ROOM,
	from: { kind: "web" },
	text,
	mentions: [],
	notified: [],
	urgent: false,
	hops: 0,
	at: iso(seq * 1_000),
});
const WELCOME = {
	type: "welcome",
	serverVersion: "0.13.0",
	transportVersion: 2,
	limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 },
};

let sockets: MockWebSocket[] = [];

class MockWebSocket implements WebSocketLike {
	readyState = 0;
	onopen: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onclose: ((event: CloseEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	readonly sent: string[] = [];
	constructor(readonly url: string) {
		sockets.push(this);
	}
	send(text: string) {
		this.sent.push(text);
	}
	close() {
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.onopen?.(new Event("open"));
	}
	receive(frame: unknown) {
		this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
	}
	serverClose(code = 1006) {
		this.readyState = 3;
		this.onclose?.(new CloseEvent("close", { code, reason: "" }));
	}
}

beforeEach(() => {
	sockets = [];
	vi.stubGlobal("WebSocket", MockWebSocket);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function roomServer(extra?: { messages?: RelayRoomMessage[]; online?: ReturnType<typeof onlineSession>[]; members?: unknown[] }) {
	const messages = extra?.messages ?? [roomMessage(1, "first")];
	return createFakeServer({
		features: ["relay", "nodes"],
		online: extra?.online ?? [],
		relayRooms: [
			{
				room: {
					name: ROOM,
					createdAt: iso(0),
					updatedAt: iso(1_000),
					messageCount: messages.length,
					members: (extra?.members as never) ?? [],
					lastMessage: messages.at(-1),
				},
				messages,
			},
		],
	});
}

async function openLive(server: ReturnType<typeof createFakeServer>, wrapper?: typeof fetch) {
	const view = renderApp(`/chatrooms/${ROOM}`, wrapper ?? server.fetch);
	await waitFor(() => expect($('[data-imessage-bubble="m-1"]')).toBeTruthy(), firstRender);
	await waitFor(() => expect(sockets).toHaveLength(1), { timeout: 1_000 });
	const socket = sockets[0]!;
	act(() => {
		socket.open();
		socket.receive(WELCOME);
	});
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
	return { view, socket };
}

describe("chatrooms live updates", () => {
	it("refetches the room and list on room_updated and keeps only room polling at 30s while the socket is open", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = roomServer();
		const { view, socket } = await openLive(server);
		try {
			const entry = server.state.relayRooms[0]!;
			const next = roomMessage(2, "live update");
			entry.messages.push(next);
			entry.room.lastMessage = next;
			entry.room.messageCount = 2;
			const count = (path: string) => server.calls.filter((call) => call === path).length;
			const detailPath = `/api/v1/relay/rooms/${ROOM}`;
			const before = { list: count("/api/v1/relay/rooms"), detail: server.calls.filter((c) => c.startsWith(detailPath)).length };
			act(() => socket.receive({ type: "room_updated", room: ROOM }));
			await waitFor(() => expect($('[data-imessage-bubble="m-2"]')).toBeTruthy(), firstRender);
			expect([
				count("/api/v1/relay/rooms") > before.list,
				server.calls.filter((c) => c.startsWith(detailPath)).length > before.detail,
			]).toEqual([true, true]);

			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			const settled = {
				list: count("/api/v1/relay/rooms"),
				detail: server.calls.filter((c) => c.startsWith(detailPath)).length,
				sessions: count("/api/v1/relay/sessions"),
				events: count("/api/v1/relay/events?limit=100"),
			};
			await act(() => vi.advanceTimersByTimeAsync(RELAY_POLL_MS + 100));
			expect({
				list: count("/api/v1/relay/rooms"),
				detail: server.calls.filter((c) => c.startsWith(detailPath)).length,
			}).toEqual({ list: settled.list, detail: settled.detail });
			expect([
				count("/api/v1/relay/sessions") > settled.sessions,
				server.calls.filter((c) => c.startsWith("/api/v1/relay/events")).length > settled.events,
			]).toEqual([true, true]);

			await act(() => vi.advanceTimersByTimeAsync(27_000));
			expect([
				count("/api/v1/relay/rooms") > settled.list,
				server.calls.filter((c) => c.startsWith(detailPath)).length > settled.detail,
			]).toEqual([true, true]);
		} finally {
			view.unmount();
		}
	});

	it("does not spin when a room_updated arrives for a left room still loading", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const other = roomMessage(1, "other");
		const server = createFakeServer({
			features: ["relay", "nodes"],
			relayRooms: [
				{
					room: {
						name: ROOM,
						createdAt: iso(0),
						updatedAt: iso(1_000),
						messageCount: 1,
						members: [],
						lastMessage: roomMessage(1, "first"),
					},
					messages: [roomMessage(1, "first")],
				},
				{
					room: {
						name: "beta",
						createdAt: iso(0),
						updatedAt: iso(1_000),
						messageCount: 1,
						members: [],
						lastMessage: other,
					},
					messages: [other],
				},
			],
		});
		const held = createDeferred<Response>();
		let heldOnce = false;
		const wrapper: typeof fetch = (input, init) => {
			const url = reqUrl(input);
			const method = init?.method ?? "GET";
			if (method === "GET" && /\/api\/v1\/relay\/rooms\/ops(?:\?|$)/.test(url) && !heldOnce) {
				heldOnce = true;
				return held.promise;
			}
			return server.fetch(input, init);
		};
		const original = QueryClient.prototype.invalidateQueries;
		let roomInvalidations = 0;
		const spy = vi.spyOn(QueryClient.prototype, "invalidateQueries").mockImplementation(function (
			this: QueryClient,
			...args: Parameters<QueryClient["invalidateQueries"]>
		) {
			const filters = args[0];
			if (
				filters &&
				typeof filters === "object" &&
				"queryKey" in filters &&
				JSON.stringify(filters.queryKey) === JSON.stringify(["relay", "room", ROOM])
			) {
				roomInvalidations += 1;
				if (roomInvalidations > 5) throw new Error("room_updated refetch loop for an inactive room");
			}
			return original.apply(this, args);
		});
		const view = renderApp("/chatrooms", wrapper);
		try {
			await waitFor(() => expect($('[data-imessage-thread="room:ops"]')).toBeTruthy(), firstRender);
			await waitFor(() => expect(sockets).toHaveLength(1), { timeout: 1_000 });
			act(() => {
				sockets[0]!.open();
				sockets[0]!.receive(WELCOME);
			});
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			fireEvent.click($('[data-imessage-thread="room:ops"]')!);
			await waitFor(() => expect(heldOnce).toBe(true), { timeout: 1_000 });
			fireEvent.click($('[data-imessage-thread="room:beta"]')!);
			await waitFor(() => expect($("[data-imessage-active-title]")?.textContent).toBe("#beta"), firstRender);
			act(() => sockets[0]!.receive({ type: "room_updated", room: ROOM }));
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			await waitFor(() => expect(roomInvalidations).toBeLessThanOrEqual(5));
			expect(roomInvalidations).toBe(1);
		} finally {
			held.resolve(await server.fetch(`/api/v1/relay/rooms/${ROOM}?limit=150`));
			spy.mockRestore();
			view.unmount();
		}
	});

	it("refetches the list and open room after reconnecting with a missed post", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = roomServer();
		const { view, socket } = await openLive(server);
		try {
			socket.serverClose();
			const entry = server.state.relayRooms[0]!;
			const missed = roomMessage(2, "missed while offline");
			entry.messages.push(missed);
			entry.room.lastMessage = missed;
			entry.room.messageCount = 2;
			await act(() => vi.advanceTimersByTimeAsync(600));
			await waitFor(() => expect(sockets.length).toBe(2), { timeout: 1_000 });
			act(() => {
				sockets[1]!.open();
				sockets[1]!.receive(WELCOME);
			});
			await waitFor(() => expect($('[data-imessage-bubble="m-2"]')).toBeTruthy(), firstRender);
		} finally {
			view.unmount();
		}
	});

	it("runs one room refetch at a time and one more after a burst of frames", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = roomServer();
		let holdNext = false;
		let held: ReturnType<typeof createDeferred<Response>> | null = null;
		let detailRequests = 0;
		let listRequests = 0;
		const wrapper: typeof fetch = (input, init) => {
			const url = reqUrl(input);
			const method = init?.method ?? "GET";
			if (method === "GET" && url.includes(`/api/v1/relay/rooms/${ROOM}`)) {
				detailRequests += 1;
				if (holdNext) {
					holdNext = false;
					held = createDeferred<Response>();
					return held.promise;
				}
			}
			if (method === "GET" && /\/api\/v1\/relay\/rooms(?:\?|$)/.test(url)) listRequests += 1;
			return server.fetch(input, init);
		};
		const { view, socket } = await openLive(server, wrapper);
		try {
			const entry = server.state.relayRooms[0]!;
			entry.messages.push(roomMessage(2, "two"), roomMessage(3, "three"));
			entry.room.lastMessage = entry.messages.at(-1);
			entry.room.messageCount = 3;
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			const detailBefore = detailRequests;
			const listBefore = listRequests;
			holdNext = true;
			act(() => socket.receive({ type: "room_updated", room: ROOM }));
			await waitFor(() => expect(held).not.toBeNull());
			expect([detailRequests - detailBefore, listRequests - listBefore]).toEqual([1, 1]);

			act(() => socket.receive({ type: "room_updated", room: ROOM }));
			await act(() => vi.advanceTimersByTimeAsync(100));
			expect([detailRequests - detailBefore, listRequests - listBefore]).toEqual([1, 1]);

			const latest = await server.fetch(`/api/v1/relay/rooms/${ROOM}?limit=150`);
			await act(async () => {
				held!.resolve(latest);
				await Promise.resolve();
				await Promise.resolve();
			});
			await waitFor(() => expect(detailRequests - detailBefore).toBe(2));
			expect(listRequests - listBefore).toBe(2);
			await waitFor(() => expect($('[data-imessage-bubble="m-3"]')).toBeTruthy(), firstRender);
		} finally {
			view.unmount();
		}
	});

	it("waits to refetch a hidden window until it becomes visible", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = roomServer();
		let detailRequests = 0;
		let listRequests = 0;
		const wrapper: typeof fetch = (input, init) => {
			const url = reqUrl(input);
			const method = init?.method ?? "GET";
			if (method === "GET" && url.includes(`/api/v1/relay/rooms/${ROOM}`)) detailRequests += 1;
			if (method === "GET" && /\/api\/v1\/relay\/rooms(?:\?|$)/.test(url)) listRequests += 1;
			return server.fetch(input, init);
		};
		const { view, socket } = await openLive(server, wrapper);
		let hidden = true;
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
		try {
			act(() => document.dispatchEvent(new Event("visibilitychange")));
			const entry = server.state.relayRooms[0]!;
			entry.messages.push(roomMessage(2, "arrived hidden"));
			entry.room.lastMessage = entry.messages.at(-1);
			entry.room.messageCount = 2;
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			const detailBefore = detailRequests;
			const listBefore = listRequests;
			act(() => socket.receive({ type: "room_updated", room: ROOM }));
			await act(() => vi.advanceTimersByTimeAsync(100));
			expect([detailRequests - detailBefore, listRequests - listBefore]).toEqual([0, 0]);

			hidden = false;
			act(() => document.dispatchEvent(new Event("visibilitychange")));
			await waitFor(() => expect($('[data-imessage-bubble="m-2"]')).toBeTruthy(), firstRender);
			expect([detailRequests - detailBefore, listRequests - listBefore]).toEqual([1, 1]);
		} finally {
			delete (document as unknown as { visibilityState?: unknown }).visibilityState;
			view.unmount();
		}
	});

	it("refetches once for the owner's own post", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = roomServer();
		let detailRequests = 0;
		let listRequests = 0;
		let socketRef: MockWebSocket | undefined;
		const wrapper: typeof fetch = async (input, init) => {
			const url = reqUrl(input);
			const method = init?.method ?? "GET";
			if (method === "GET" && url.includes(`/api/v1/relay/rooms/${ROOM}`)) detailRequests += 1;
			if (method === "GET" && /\/api\/v1\/relay\/rooms(?:\?|$)/.test(url)) listRequests += 1;
			const response = await server.fetch(input, init);
			if (method === "POST" && url.includes("/api/v1/relay/messages")) {
				socketRef?.receive({ type: "room_updated", room: ROOM });
			}
			return response;
		};
		const { view, socket } = await openLive(server, wrapper);
		socketRef = socket;
		try {
			const detailBefore = detailRequests;
			const listBefore = listRequests;
			const input = $<HTMLTextAreaElement>("[data-imessage-input]")!;
			fireEvent.change(input, { target: { value: "my own post" } });
			fireEvent.click($("[data-imessage-send]")!);
			await waitFor(() => expect($("[data-imessage-stream]")?.textContent).toContain("my own post"), firstRender);
			expect([detailRequests - detailBefore, listRequests - listBefore]).toEqual([1, 1]);
		} finally {
			view.unmount();
		}
	});

	it("leaves room members and empty project rooms alone until relay/sessions has loaded", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const restoreMedia = installMatchMedia((query) => query.includes("min-width: 1280px"));
		const messages = [roomMessage(1, "first")];
		const members = (ids: string[]): RelayRoomMember[] =>
			ids.map((sessionId) => ({
				sessionId,
				name: sessionId,
				device: "mini",
				state: "idle",
				online: true,
				joinedAt: iso(0),
			}));
		const server = createFakeServer({
			features: ["relay", "nodes"],
			online: [],
			relayRooms: [
				{
					room: {
						name: ROOM,
						createdAt: iso(0),
						updatedAt: iso(1_000),
						messageCount: 1,
						members: members(["s-lead"]),
						lastMessage: messages[0],
					},
					messages,
				},
				{
					room: {
						name: "proj-alpha",
						kind: "project",
						createdAt: iso(0),
						updatedAt: iso(1_000),
						messageCount: 0,
						members: members(["s-one", "s-two"]),
					},
					messages: [],
				},
			],
		});
		const held = createDeferred<Response>();
		let heldOnce = false;
		const wrapper: typeof fetch = (input, init) => {
			const url = reqUrl(input);
			const method = init?.method ?? "GET";
			if (method === "GET" && url.includes("/api/v1/relay/sessions") && !heldOnce) {
				heldOnce = true;
				return held.promise;
			}
			return server.fetch(input, init);
		};
		const view = renderApp(`/chatrooms/${ROOM}`, wrapper);
		try {
			await waitFor(() => expect($("[data-imessage-active-title]")?.textContent).toBe("#ops"), firstRender);
			await waitFor(() => expect($("[data-imessage-room-members]")?.textContent).toContain("s-lead"), firstRender);
			await waitFor(() => expect(sockets).toHaveLength(1), { timeout: 1_000 });
			act(() => {
				sockets[0]!.open();
				sockets[0]!.receive(WELCOME);
			});
			expect($("[data-imessage-room-members]")?.textContent).toContain("Idle");
			expect($("[data-imessage-room-members]")?.textContent).not.toContain("Offline");
			expect($('[data-imessage-thread="room:proj-alpha"]')).toBeTruthy();
			held.resolve(await server.fetch(`/api/v1/relay/sessions`));
			await waitFor(() => expect($("[data-imessage-room-members]")?.textContent).toContain("Offline"), firstRender);
			await waitFor(() => expect($('[data-imessage-thread="room:proj-alpha"]')).toBeNull(), firstRender);
		} finally {
			restoreMedia();
			view.unmount();
		}
	});

	it("lays fresh session presence over room members without refetching the room", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const restoreMedia = installMatchMedia((query) => query.includes("min-width: 1280px"));
		const server = roomServer({
			online: [onlineSession("s-lead", { name: "Lead", state: "busy" })],
			members: [
				{
					sessionId: "s-lead",
					name: "Lead",
					device: "mini",
					state: "idle",
					online: true,
					joinedAt: iso(0),
				},
			],
		});
		const { view } = await openLive(server);
		try {
			const detailPath = `/api/v1/relay/rooms/${ROOM}`;
			const detailBefore = server.calls.filter((c) => c.startsWith(detailPath)).length;
			server.state.online = [];
			await act(() => vi.advanceTimersByTimeAsync(RELAY_POLL_MS + 100));
			expect(server.calls.filter((c) => c.startsWith(detailPath)).length).toBe(detailBefore);
			await waitFor(() => expect($("[data-imessage-room-members]")?.textContent).toContain("Offline"));
		} finally {
			restoreMedia();
			view.unmount();
		}
	});
});
