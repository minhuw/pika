import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RELAY_POLL_MS } from "../src/lib/relay";
import type { RelayRoomMember, RelayRoomMessage } from "../src/lib/types";
import { iso, onlineSession, relayEvent } from "./support/fixtures";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { createDeferred, jsonResponse } from "./support/workspace";

const ROOM_CAP = 150;
const DM_CAP = 100;

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const click = (sel: string) => fireEvent.click($(sel)!);
const waitSel = <T extends HTMLElement = HTMLElement>(sel: string) =>
	waitFor(() => {
		const node = $<T>(sel);
		expect(node).toBeTruthy();
		return node!;
	}, firstRender);
const reqUrl = (input: RequestInfo | URL) => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
const advancePoll = () => act(() => vi.advanceTimersByTimeAsync(RELAY_POLL_MS));
const roomMessage = (room: string, seq: number, text = `Message ${seq}`): RelayRoomMessage => ({
	id: `m-${seq}`,
	seq,
	room,
	from: { kind: "session", sessionId: "s-lead", device: "mini", name: "Lead", project: "pika" },
	text,
	mentions: [],
	notified: [],
	urgent: false,
	hops: 1,
	at: iso(seq * 1_000),
});
const member = (sessionId: string, name: string, at = new Date().toISOString()): RelayRoomMember => ({
	sessionId,
	device: "mini",
	name,
	project: "pika",
	state: "idle",
	online: true,
	joinedAt: at,
});
const opsServer = (
	opts: { messages?: RelayRoomMessage[]; members?: RelayRoomMember[]; topic?: string; online?: ReturnType<typeof onlineSession>[] } = {},
) => {
	const at = new Date().toISOString();
	const messages = opts.messages ?? [];
	return createFakeServer({
		online: opts.online ?? [],
		relayRooms: [
			{
				room: {
					name: "ops",
					createdAt: at,
					updatedAt: at,
					messageCount: messages.length,
					members: opts.members ?? [],
					...(opts.topic ? { topic: opts.topic } : {}),
					...(messages.length ? { lastMessage: messages.at(-1) } : {}),
				},
				messages,
			},
		],
	});
};
const interceptFetch =
	(
		server: ReturnType<typeof createFakeServer>,
		match: (method: string, url: string) => Response | Promise<Response> | null,
	): typeof fetch =>
	(input, init) => {
		const hit = match(init?.method ?? "GET", reqUrl(input));
		return hit ? Promise.resolve(hit) : server.fetch(input, init);
	};

async function expectAlert(sel: string, parts: string[]) {
	const el = await waitSel(sel);
	expect(el.getAttribute("role")).toBe("alert");
	for (const p of parts) expect(el.textContent).toContain(p);
	return el;
}

function mockStreamGeometry(initialScrollHeight: number, clientHeight = 400) {
	let scrollHeight = initialScrollHeight;
	const proto = HTMLElement.prototype;
	const saved = {
		scrollHeight: Object.getOwnPropertyDescriptor(proto, "scrollHeight"),
		clientHeight: Object.getOwnPropertyDescriptor(proto, "clientHeight"),
	};
	for (const [key, getVal] of [
		["scrollHeight", () => scrollHeight],
		["clientHeight", () => clientHeight],
	] as const) {
		Object.defineProperty(proto, key, {
			configurable: true,
			get(this: HTMLElement) {
				return this.hasAttribute("data-imessage-stream") ? getVal() : 0;
			},
		});
	}
	return {
		setScrollHeight: (next: number) => {
			scrollHeight = next;
		},
		restore: () => {
			for (const [k, desc] of Object.entries(saved)) {
				if (desc) Object.defineProperty(proto, k, desc);
				else delete (proto as unknown as Record<string, unknown>)[k];
			}
		},
	};
}

function mockGrowingStreamGeometry() {
	const proto = HTMLElement.prototype;
	const saved = {
		scrollHeight: Object.getOwnPropertyDescriptor(proto, "scrollHeight"),
		clientHeight: Object.getOwnPropertyDescriptor(proto, "clientHeight"),
	};
	Object.defineProperty(proto, "scrollHeight", {
		configurable: true,
		get(this: HTMLElement) {
			if (!this.hasAttribute("data-imessage-stream")) return 0;
			return 400 + 24 * this.querySelectorAll("[data-imessage-bubble]").length;
		},
	});
	Object.defineProperty(proto, "clientHeight", {
		configurable: true,
		get(this: HTMLElement) {
			return this.hasAttribute("data-imessage-stream") ? 400 : 0;
		},
	});
	return () => {
		for (const [k, desc] of Object.entries(saved)) {
			if (desc) Object.defineProperty(proto, k, desc);
			else delete (proto as unknown as Record<string, unknown>)[k];
		}
	};
}

async function withNoUnhandled(run: () => Promise<void>) {
	const reasons: unknown[] = [];
	const onUnhandled = (reason: unknown) => reasons.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		await run();
		expect(reasons).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
}

let restoreGeometry: (() => void) | null = null;
afterEach(() => {
	restoreGeometry?.();
	restoreGeometry = null;
	vi.useRealTimers();
});

async function waitStream(expectedBubbles: number, expectedTop: number) {
	const stream = await waitFor(() => {
		const node = $("[data-imessage-stream]");
		expect(node?.querySelectorAll("[data-imessage-bubble]").length).toBe(expectedBubbles);
		return node!;
	}, firstRender);
	expect(stream.scrollTop).toBe(expectedTop);
	return stream;
}

async function mountCappedRoom() {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const geometry = mockStreamGeometry(3_000);
	restoreGeometry = geometry.restore;
	const server = opsServer({
		online: [onlineSession("s-lead", { name: "Lead" })],
		members: [member("s-lead", "Lead")],
		messages: Array.from({ length: ROOM_CAP }, (_, i) => roomMessage("ops", i + 1)),
	});
	renderApp("/chatrooms/ops", server.fetch);
	const stream = await waitStream(ROOM_CAP, 3_000);
	const pushAtCap = async (seq: number, height: number, text?: string) => {
		const nextMsg = roomMessage("ops", seq, text);
		const entry = server.state.relayRooms[0]!;
		entry.messages = [...entry.messages.slice(1), nextMsg];
		entry.room.lastMessage = nextMsg;
		entry.room.messageCount = seq;
		geometry.setScrollHeight(height);
		await advancePoll();
		await waitFor(() => expect(stream.querySelector(`[data-imessage-bubble="m-${seq}"]`)).toBeTruthy());
	};
	return { stream, pushAtCap };
}

describe("Messenger auto-scroll at the 150-message cap", () => {
	it("continues auto-scrolling when a room stays at the 150-message cap and drops the oldest message", async () => {
		const { stream, pushAtCap } = await mountCappedRoom();
		await pushAtCap(ROOM_CAP + 1, 3_120, "Message 151 at cap");
		expect([
			stream.querySelector('[data-imessage-bubble="m-1"]'),
			stream.querySelectorAll("[data-imessage-bubble]").length,
			stream.scrollTop,
		]).toEqual([null, ROOM_CAP, 3_120]);
	});

	it("preserves the user-scrolled-up guard at the 150-message cap and resumes auto-scroll after jumping to latest", async () => {
		const { stream, pushAtCap } = await mountCappedRoom();
		stream.scrollTop = 1_000;
		fireEvent.scroll(stream);
		expect($("[data-imessage-jump-latest]")).toBeTruthy();
		expect([stream.classList.contains("pb-1"), $("[data-imessage-jump-latest]")!.parentElement!.previousElementSibling === stream]).toEqual(
			[true, true],
		);

		await pushAtCap(ROOM_CAP + 1, 3_120);
		expect([stream.scrollTop, Boolean($("[data-imessage-jump-latest]"))]).toEqual([1_000, true]);

		click("[data-imessage-jump-latest]");
		expect([stream.scrollTop, $("[data-imessage-jump-latest]")]).toEqual([3_120, null]);
		expect(stream.classList.contains("pb-10")).toBe(true);

		await pushAtCap(ROOM_CAP + 2, 3_240);
		expect(stream.scrollTop).toBe(3_240);
	});

	it("continues auto-scrolling DM streams when events roll over at the 100-event cap", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const geometry = mockStreamGeometry(2_400);
		restoreGeometry = geometry.restore;
		const dm = (seq: number, agoMs: number, text = `DM ${seq}`) =>
			relayEvent(`dm-${seq}`, agoMs, {
				from: { kind: "session", sessionId: "s-web", device: "mini", name: "Frontend" },
				to: { sessionId: "s-other", name: "Reviewer" },
				text,
			});
		const server = createFakeServer({
			online: [onlineSession("s-web", { name: "Frontend" })],
			relayEvents: Array.from({ length: DM_CAP }, (_, i) => dm(DM_CAP - i, (i + 1) * 1_000)),
		});
		renderApp("/chatrooms?dm=s-web", server.fetch);
		const stream = await waitStream(DM_CAP, 2_400);

		server.state.relayEvents.unshift(dm(101, 0, "DM 101 at cap"));
		geometry.setScrollHeight(2_520);
		await advancePoll();
		await waitFor(() => expect(stream.querySelector('[data-imessage-bubble="dm-101"]')).toBeTruthy());
		expect([
			stream.querySelector('[data-imessage-bubble="dm-1"]'),
			stream.querySelectorAll("[data-imessage-bubble]").length,
			stream.scrollTop,
		]).toEqual([null, DM_CAP, 2_520]);
	});
});

describe("Messenger room scrollback", () => {
	it("loads older pages when scrolling up, keeps the place, merges by seq, keeps them on refresh, and shows the start", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		restoreGeometry = mockGrowingStreamGeometry();
		const server = opsServer({
			online: [onlineSession("s-lead", { name: "Lead" })],
			members: [member("s-lead", "Lead")],
			messages: Array.from({ length: 420 }, (_, i) => roomMessage("ops", i + 1)),
		});
		renderApp("/chatrooms/ops", server.fetch);
		const stream = await waitFor(() => {
			const node = $("[data-imessage-stream]");
			expect(node?.querySelectorAll("[data-imessage-bubble]").length).toBe(150);
			return node!;
		}, firstRender);
		expect([
			Boolean(stream.querySelector('[data-imessage-bubble="m-271"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-270"]')),
			Boolean($("[data-room-start]")),
		]).toEqual([true, false, false]);

		const beforeHeight = stream.scrollHeight;
		stream.scrollTop = 120;
		fireEvent.scroll(stream);
		await waitFor(
			() => expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBe(300),
			firstRender,
		);
		expect([
			Boolean(stream.querySelector('[data-imessage-bubble="m-121"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-270"]')),
			server.calls.some((c) => c.includes("before=271")),
		]).toEqual([true, true, true]);
		const delta = stream.scrollHeight - beforeHeight;
		expect(stream.scrollTop).toBe(120 + delta);

		stream.scrollTop = 0;
		fireEvent.scroll(stream);
		await waitFor(
			() => expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBe(420),
			firstRender,
		);
		expect([
			Boolean(stream.querySelector('[data-imessage-bubble="m-1"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-270"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-421"]')),
			$("[data-room-start]")?.textContent?.trim(),
		]).toEqual([true, true, false, "Start of #ops"]);

		const entry = server.state.relayRooms[0]!;
		await advancePoll();
		expect([
			stream.querySelectorAll("[data-imessage-bubble]").length,
			Boolean(stream.querySelector('[data-imessage-bubble="m-1"]')),
		]).toEqual([420, true]);

		const next = roomMessage("ops", 421);
		entry.messages.push(next);
		entry.room.lastMessage = next;
		entry.room.messageCount = 421;
		await advancePoll();
		await waitFor(
			() => expect(stream.querySelector('[data-imessage-bubble="m-421"]')).toBeTruthy(),
			firstRender,
		);
		expect([
			stream.querySelectorAll("[data-imessage-bubble]").length,
			Boolean(stream.querySelector('[data-imessage-bubble="m-271"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-1"]')),
		]).toEqual([421, true, true]);
	});

	it("restarts from the newest page when many messages arrive after a hidden tab", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		restoreGeometry = mockGrowingStreamGeometry();
		const server = opsServer({
			members: [member("s-lead", "Lead")],
			messages: Array.from({ length: 420 }, (_, i) => roomMessage("ops", i + 1)),
		});
		renderApp("/chatrooms/ops", server.fetch);
		const stream = await waitFor(() => {
			const node = $("[data-imessage-stream]");
			expect(node?.querySelectorAll("[data-imessage-bubble]").length).toBe(150);
			return node!;
		}, firstRender);
		stream.scrollTop = 120;
		fireEvent.scroll(stream);
		await waitFor(() => expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBe(300), firstRender);

		const entry = server.state.relayRooms[0]!;
		for (let seq = 421; seq <= 620; seq++) entry.messages.push(roomMessage("ops", seq));
		entry.room.lastMessage = entry.messages.at(-1);
		entry.room.messageCount = 620;
		await advancePoll();
		await waitFor(() => expect(stream.querySelector('[data-imessage-bubble="m-620"]')).toBeTruthy(), firstRender);
		expect([
			stream.querySelectorAll("[data-imessage-bubble]").length,
			Boolean(stream.querySelector('[data-imessage-bubble="m-471"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-121"]')),
		]).toEqual([150, true, false]);
		stream.scrollTop = 0;
		fireEvent.scroll(stream);
		await waitFor(() => expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBe(300), firstRender);
		expect([
			server.calls.some((c) => c.includes("before=471")),
			Boolean(stream.querySelector('[data-imessage-bubble="m-470"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-271"]')),
		]).toEqual([true, true, false]);
	});

	it("merges the newest page while an older page is loading so no messages are skipped", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		restoreGeometry = mockGrowingStreamGeometry();
		const server = opsServer({
			members: [member("s-lead", "Lead")],
			messages: Array.from({ length: 420 }, (_, i) => roomMessage("ops", i + 1)),
		});
		const older = createDeferred<Response>();
		let olderRequests = 0;
		renderApp(
			"/chatrooms/ops",
			interceptFetch(server, (m, u) => {
				if (m !== "GET" || !u.includes("/api/v1/relay/rooms/ops") || !u.includes("before=271")) return null;
				olderRequests += 1;
				return older.promise;
			}),
		);
		const stream = await waitFor(() => {
			const node = $("[data-imessage-stream]");
			expect(node?.querySelectorAll("[data-imessage-bubble]").length).toBe(150);
			return node!;
		}, firstRender);
		stream.scrollTop = 120;
		fireEvent.scroll(stream);
		await waitFor(() => expect(olderRequests).toBe(1));

		const entry = server.state.relayRooms[0]!;
		for (const seq of [421, 422]) entry.messages.push(roomMessage("ops", seq));
		entry.room.lastMessage = entry.messages.at(-1);
		entry.room.messageCount = 422;
		await advancePoll();
		await waitFor(() => expect(stream.querySelector('[data-imessage-bubble="m-422"]')).toBeTruthy(), firstRender);
		expect([
			stream.querySelectorAll("[data-imessage-bubble]").length,
			Boolean(stream.querySelector('[data-imessage-bubble="m-271"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-272"]')),
		]).toEqual([152, true, true]);

		await act(async () => {
			older.resolve(
				jsonResponse({
					room: entry.room,
					messages: Array.from({ length: 150 }, (_, i) => roomMessage("ops", i + 121)),
					hasMore: true,
					nextBefore: 121,
				}),
			);
			await Promise.resolve();
		});
		expect([
			stream.querySelectorAll("[data-imessage-bubble]").length,
			Boolean(stream.querySelector('[data-imessage-bubble="m-121"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-270"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-271"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-272"]')),
			Boolean(stream.querySelector('[data-imessage-bubble="m-422"]')),
		]).toEqual([302, true, true, true, true, true]);
	});

	it("loads older again only from the Retry button after a failed older page", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		restoreGeometry = mockGrowingStreamGeometry();
		const server = opsServer({
			members: [member("s-lead", "Lead")],
			messages: Array.from({ length: 420 }, (_, i) => roomMessage("ops", i + 1)),
		});
		let fail = true;
		let olderRequests = 0;
		renderApp(
			"/chatrooms/ops",
			interceptFetch(server, (m, u) => {
				if (m !== "GET" || !u.includes("/api/v1/relay/rooms/ops") || !u.includes("before=271")) return null;
				olderRequests += 1;
				return fail ? jsonResponse({ error: "temporary" }, 500) : null;
			}),
		);
		const stream = await waitFor(() => {
			const node = $("[data-imessage-stream]");
			expect(node?.querySelectorAll("[data-imessage-bubble]").length).toBe(150);
			return node!;
		}, firstRender);
		stream.scrollTop = 120;
		fireEvent.scroll(stream);
		const alert = await waitSel("[data-imessage-room-error]");
		expect(alert.textContent).toContain("temporary");
		const beforeCalls = olderRequests;
		stream.scrollTop = 80;
		fireEvent.scroll(stream);
		await act(async () => {
			await Promise.resolve();
		});
		expect(olderRequests).toBe(beforeCalls);

		fail = false;
		fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBe(300), firstRender);
		expect($("[data-imessage-room-error]")).toBeNull();
	});

	it("discards an older page answer after switching away and back", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		restoreGeometry = mockGrowingStreamGeometry();
		const at = iso(0);
		const room = (name: string) => ({
			room: {
				name,
				createdAt: at,
				updatedAt: at,
				messageCount: name === "ops" ? 420 : 1,
				members: [member("s-lead", "Lead")],
				lastMessage: roomMessage(name, name === "ops" ? 420 : 1),
			},
			messages:
				name === "ops"
					? Array.from({ length: 420 }, (_, i) => roomMessage("ops", i + 1))
					: [roomMessage("beta", 1)],
		});
		const server = createFakeServer({ relayRooms: [room("ops"), room("beta")] });
		const older = createDeferred<Response>();
		let olderRequests = 0;
		renderApp(
			"/chatrooms/ops",
			interceptFetch(server, (m, u) => {
				if (m !== "GET" || !u.includes("/api/v1/relay/rooms/ops") || !u.includes("before=271")) return null;
				olderRequests += 1;
				return older.promise;
			}),
		);
		const stream = await waitFor(() => {
			const node = $("[data-imessage-stream]");
			expect(node?.querySelectorAll("[data-imessage-bubble]").length).toBe(150);
			return node!;
		}, firstRender);
		stream.scrollTop = 120;
		fireEvent.scroll(stream);
		await waitFor(() => expect(olderRequests).toBe(1));
		fireEvent.click($('[data-imessage-thread="room:beta"]')!);
		await waitFor(() => expect($("[data-imessage-active-title]")?.textContent).toBe("#beta"), firstRender);
		fireEvent.click($('[data-imessage-thread="room:ops"]')!);
		await waitFor(() => expect($("[data-imessage-active-title]")?.textContent).toBe("#ops"), firstRender);
		await act(async () => {
			older.resolve(
				jsonResponse({
					room: server.state.relayRooms[0]!.room,
					messages: Array.from({ length: 150 }, (_, i) => roomMessage("ops", i + 121)),
					hasMore: true,
					nextBefore: 121,
				}),
			);
			await Promise.resolve();
		});
		const current = $("[data-imessage-stream]")!;
		expect([
			current.querySelectorAll("[data-imessage-bubble]").length,
			Boolean(current.querySelector('[data-imessage-bubble="m-270"]')),
		]).toEqual([150, false]);
	});

	it("starts fresh for a recreated room and is empty after a 404", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		restoreGeometry = mockGrowingStreamGeometry();
		const server = opsServer({
			members: [member("s-lead", "Lead")],
			messages: Array.from({ length: 420 }, (_, i) => roomMessage("ops", i + 1)),
		});
		renderApp("/chatrooms/ops", server.fetch);
		const stream = await waitFor(() => {
			const node = $("[data-imessage-stream]");
			expect(node?.querySelectorAll("[data-imessage-bubble]").length).toBe(150);
			return node!;
		}, firstRender);
		stream.scrollTop = 120;
		fireEvent.scroll(stream);
		await waitFor(() => expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBe(300), firstRender);

		const entry = server.state.relayRooms[0]!;
		const recreatedAt = iso(999_000);
		const fresh: RelayRoomMessage = { ...roomMessage("ops", 1, "new room"), id: "new-1", at: recreatedAt };
		entry.room.createdAt = recreatedAt;
		entry.room.updatedAt = recreatedAt;
		entry.room.messageCount = 1;
		entry.room.lastMessage = fresh;
		entry.messages = [fresh];
		await advancePoll();
		await waitFor(() => expect(stream.querySelector('[data-imessage-bubble="new-1"]')).toBeTruthy(), firstRender);
		expect([
			stream.querySelectorAll("[data-imessage-bubble]").length,
			Boolean(stream.querySelector('[data-imessage-bubble="m-271"]')),
			$("[data-room-start]")?.textContent?.trim(),
		]).toEqual([1, false, "Start of #ops"]);

		server.state.relayRooms = [];
		await advancePoll();
		await waitFor(() => expect($("[data-imessage-stream]")).toBeNull(), firstRender);
		expect($('[data-imessage-bubble="new-1"]')).toBeNull();
	});
});

describe("Messenger async error handling", () => {
	it("surfaces send rejections, resets sending state, preserves the draft, and clears stale errors on thread switch", async () => {
		await withNoUnhandled(async () => {
			const server = opsServer({ online: [onlineSession("s-web", { name: "Frontend" })], members: [member("s-web", "Frontend")] });
			server.state.relayEvents.push(
				relayEvent("dm-init", 60_000, { from: { kind: "web" }, to: { sessionId: "s-web", name: "Frontend" }, text: "Ping" }),
			);
			const pending = createDeferred<Response>();
			renderApp(
				"/chatrooms/ops",
				interceptFetch(server, (m, u) => (m === "POST" && u.includes("/api/v1/relay/messages") ? pending.promise : null)),
			);

			const input = await waitSel<HTMLTextAreaElement>("[data-imessage-input]");
			const sendBtn = $<HTMLButtonElement>("[data-imessage-send]")!;
			fireEvent.change(input, { target: { value: "Deploy status update" } });
			fireEvent.click(sendBtn);
			await waitFor(() => expect(sendBtn.disabled).toBe(true));
			// The round 28px submit stays icon-only while sending (aria-label carries the state).
			expect(sendBtn.textContent).toBe("");
			expect(sendBtn.getAttribute("aria-label")).toBe("Sending");
			expect(sendBtn.getAttribute("data-sending")).toBe("true");

			await act(async () => {
				pending.reject(new Error("Relay backend unreachable"));
				await Promise.resolve();
			});
			await expectAlert('[data-imessage-feedback="error"]', ["Relay backend unreachable"]);
			expect([sendBtn.disabled, sendBtn.getAttribute("aria-label"), sendBtn.textContent, input.value]).toEqual([
				false,
				"Send message",
				"",
				"Deploy status update",
			]);

			click('[data-imessage-thread="dm:s-web"]');
			await waitFor(() => expect($('[data-imessage-feedback="error"]')).toBeNull());
		});
	});

	it("surfaces room history load errors with Retry instead of false empty or missing-room states", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		await withNoUnhandled(async () => {
			const server = opsServer({ messages: [roomMessage("ops", 1, "Recovered history message")] });
			let failDetail = true;
			const first = renderApp(
				"/chatrooms/ops",
				interceptFetch(server, (m, u) =>
					m === "GET" && /\/api\/v1\/relay\/rooms\/ops(?:\?|$)/.test(u) && failDetail
						? jsonResponse({ error: "database temporarily locked" }, 500)
						: null,
				),
			);
			const alert = await expectAlert("[data-imessage-room-error]", ["Couldn’t load room history", "database temporarily locked"]);
			expect(screen.queryByText(/Nothing posted in/i)).toBeNull();

			failDetail = false;
			fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
			await waitSel('[data-imessage-bubble="m-1"]');
			expect($("[data-imessage-room-error]")).toBeNull();

			failDetail = true;
			await advancePoll();
			await expectAlert("[data-imessage-room-error]", ["Couldn’t refresh room history"]);
			expect($('[data-imessage-bubble="m-1"]')).toBeTruthy();
			first.unmount();

			renderApp(
				"/chatrooms/ops",
				interceptFetch(server, (m, u) =>
					m === "GET" && u.includes("/api/v1/relay/rooms") ? jsonResponse({ error: "upstream timeout" }, 503) : null,
				),
			);
			await expectAlert("[data-imessage-room-error]", ["Couldn’t load #ops", "upstream timeout"]);
			expect(screen.queryByText(/does not exist/i)).toBeNull();
			await expectAlert("[data-imessage-rooms-error]", ["upstream timeout"]);
		});
	});

	it("surfaces member, representative, topic, and room-deletion errors without unhandled rejections or stuck loading states", async () => {
		await withNoUnhandled(async () => {
			const server = opsServer({
				online: [onlineSession("s-lead", { name: "Lead" }), onlineSession("s-web", { name: "Frontend" })],
				members: [member("s-lead", "Lead")],
				topic: "Original topic",
			});
			renderApp(
				"/chatrooms/ops",
				interceptFetch(server, (m, u) => {
					if (m === "POST" && u.includes("/api/v1/relay/rooms/ops/members")) return jsonResponse({ error: "member mutation failed" }, 500);
					if (m === "POST" && /\/api\/v1\/relay\/rooms(?:\?|$)/.test(u)) return jsonResponse({ error: "topic save failed" }, 500);
					if (m === "DELETE" && u.includes("/api/v1/relay/rooms/ops")) return jsonResponse({ error: "delete room failed" }, 500);
					return null;
				}),
			);
			await waitFor(() => expect($("[data-imessage-active-title]")?.textContent).toBe("#ops"), firstRender);

			click("[data-imessage-manage-members]");
			const lead = await waitSel('[data-imessage-member="s-lead"]');
			for (const action of ["represent", "remove"]) {
				const item = async () => {
					fireEvent.contextMenu(lead, { clientX: 10, clientY: 10 });
					return waitSel(`[data-menu-item="${action}"]`);
				};
				fireEvent.click(await item());
				const err = await expectAlert("[data-imessage-member-error]", ["member mutation failed"]);
				const again = await item();
				expect(again.matches(":disabled, [aria-disabled='true'], [data-disabled]")).toBe(false);
				fireEvent.keyDown(again, { key: "Escape" });
				await waitFor(() => expect($("[data-menu-item]")).toBeNull());
				fireEvent.click(within(err).getByRole("button", { name: "Dismiss member error" }));
				expect($("[data-imessage-member-error]")).toBeNull();
			}
			click("[data-imessage-add-agent]");
			const add = await waitSel<HTMLButtonElement>('[data-imessage-toggle-member="s-web"]');
			fireEvent.click(add);
			await expectAlert("[data-imessage-add-error]", ["member mutation failed"]);
			expect($<HTMLButtonElement>('[data-imessage-toggle-member="s-web"]')!.disabled).toBe(false);
			fireEvent.keyDown(screen.getByRole("dialog", { name: "Add agent to #ops" }), { key: "Escape" });
			await waitFor(() => expect($("[data-imessage-add-members]")).toBeNull());

			click("[data-imessage-room-menu]");
			fireEvent.click(await waitSel("[data-imessage-edit-topic]"));
			const topicInput = screen.getByLabelText("Room topic") as HTMLInputElement;
			fireEvent.change(topicInput, { target: { value: "New topic" } });
			fireEvent.submit(topicInput.closest("form")!);
			await expectAlert("[data-imessage-topic-error]", ["topic save failed"]);
			expect(within(topicInput.closest("form")!).getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(false);

			click("[data-imessage-room-menu]");
			fireEvent.click(await waitSel("[data-imessage-delete-room-ask]"));
			const confirmDelete = $<HTMLButtonElement>("[data-imessage-delete-room]")!;
			fireEvent.click(confirmDelete);
			await expectAlert("[data-imessage-delete-error]", ["delete room failed"]);
			expect([confirmDelete.disabled, confirmDelete.textContent]).toEqual([false, "Delete room"]);
			await act(() => Promise.resolve());
		});
	});
});
