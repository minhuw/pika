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
