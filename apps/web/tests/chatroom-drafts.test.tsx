/** What is typed for a room or a session stays with it, and only what was sent goes. */
import { isValidEntry } from "@pika/outbox";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiContext, PikaApi } from "../src/lib/api";
import { createMemoryMessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import { FloatingHighlightsCard } from "../src/nodes/workspace/FloatingHighlightsCard";
import { onlineSession, relayEvent } from "./support/fixtures";
import { firstRender, preloadWorkspace, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const at = "2026-12-24T09:00:00Z";
const room = (name: string, lastAt = at) => ({
	room: {
		name,
		createdAt: at,
		updatedAt: lastAt,
		messageCount: 0,
		members: [
			{ sessionId: "s-web", name: "Frontend", project: "pika", device: "mini", state: "idle" as const, online: true, joinedAt: at },
		],
	},
	messages: [],
});
const draftEntries = () =>
	Object.keys(localStorage)
		.filter((key) => key.startsWith("pika-outbox-row:"))
		.map((key) => {
			try {
				return JSON.parse(localStorage.getItem(key)!) as Record<string, unknown>;
			} catch {
				return undefined;
			}
		})
		.filter((row): row is Record<string, unknown> => Boolean(row && isValidEntry(row) && row.kind === "message"));
const reply = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const posted = () => reply({ id: "m1", status: "delivered", notified: [] });

/** Each message waits for `answer`. */
function gated(inner: typeof fetch) {
	const sent: Record<string, unknown>[] = [];
	const waiting: ((response: Response) => void)[] = [];
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (init?.method !== "POST" || !url.includes("/relay/messages")) return inner(input, init);
		sent.push(JSON.parse(String(init.body)));
		return new Promise<Response>((resolve) => waiting.push(resolve));
	}) as typeof fetch;
	const answer = async (response = posted()) => {
		await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
		await act(async () => {
			waiting.shift()!(response);
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
	};
	return { fetchImpl, sent, answer };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

beforeAll(preloadWorkspace, 60_000);

describe.each(["/chatrooms", "/workspace/chatrooms"])("a message typed in %s", (base) => {
	const field = () => $<HTMLTextAreaElement>("[data-imessage-input]")!;
	const type = (value: string) => fireEvent.change(field(), { target: { value } });
	const word = (key: string) => $(`[data-imessage-thread="${key}"]`)?.textContent?.includes("Draft");
	const select = async (key: string) => {
		fireEvent.click(await waitFor(() => $(`[data-imessage-thread="${key}"]`)!));
		await waitFor(() => expect($(`[data-imessage-thread="${key}"]`)?.getAttribute("data-active")).toBe("true"));
		await waitFor(() => expect(field()).toBeTruthy());
	};
	const open = async (path = `${base}/alpha`) => {
		const server = createFakeServer({
			online: [onlineSession("s-web", { name: "Frontend" })],
			relayRooms: [room("alpha"), room("beta")],
			relayEvents: [relayEvent("dm-1", 60_000, { from: { kind: "web" }, to: { sessionId: "s-web", name: "Frontend" }, text: "Ping" })],
		});
		const gate = gated(server.fetch);
		const view = renderApp(path, gate.fetchImpl);
		await waitFor(() => expect(field()).toBeTruthy(), firstRender);
		await waitFor(() => expect($('[data-imessage-thread="room:beta"]')).toBeTruthy());
		return { ...gate, server, view };
	};

	it("stays in its room, which says Draft, and is there after a reload", async () => {
		const { view } = await open();
		type("for alpha");
		await select("room:beta");
		expect([field().value, word("room:alpha"), word("room:beta")]).toEqual(["", true, false]);
		await select("dm:s-web");
		expect(field().value).toBe("");
		type("for the session");
		await select("room:alpha");
		expect([field().value, word("dm:s-web")]).toEqual(["for alpha", true]);
		view.unmount();
		await open();
		expect(field().value).toBe("for alpha");
	});

	it("goes when it was taken, also after the owner left the room during the send", async () => {
		const { sent, answer } = await open();
		type("for alpha");
		fireEvent.click($("[data-imessage-send]")!);
		await select("room:beta");
		type("for beta");
		await answer();
		expect([sent.map((item) => [item.room, item.text]), field().value]).toEqual([[["alpha", "for alpha"]], "for beta"]);
		await select("room:alpha");
		await waitFor(() => expect([field().value, draftEntries().length]).toEqual(["", 1]));
	});

	it("keeps what is typed during the send, and gives a refused message back above it", async () => {
		const { answer } = await open();
		type("one");
		fireEvent.click($("[data-imessage-send]")!);
		type("two");
		await answer();
		expect(field().value).toBe("two");
		fireEvent.click($("[data-imessage-send]")!);
		type("three");
		await answer(reply({ error: "no" }, 500));
		await select("room:beta");
		await select("room:alpha");
		expect(field().value).toBe("two\n\nthree");
	});

	it("is neither sent nor changed while an input method composes", async () => {
		const { sent, answer } = await open();
		type("one");
		fireEvent.click($("[data-imessage-send]")!);
		field().focus();
		fireEvent.compositionStart(field());
		type("zhong");
		await answer(reply({ error: "no" }, 500));
		expect(field().value).toBe("zhong");
		fireEvent.keyDown(field(), { key: "Enter", metaKey: true, keyCode: 229 });
		fireEvent.click($("[data-imessage-send]")!);
		expect(sent).toHaveLength(1);
		type("中");
		fireEvent.compositionEnd(field(), { data: "中" });
		expect(field().value).toBe("中");
		fireEvent.click($("[data-imessage-send]")!);
		await waitFor(() => expect(sent.map((item) => item.text)).toEqual(["one", "中"]));
	});

	it("goes with its room when that is deleted", async () => {
		await open();
		type("for alpha");
		await waitFor(() => expect(draftEntries()).toHaveLength(1));
		if (!$("[data-imessage-delete-room-ask]")) fireEvent.click($("[data-imessage-manage-members]")!);
		fireEvent.click($("[data-imessage-delete-room-ask]")!);
		fireEvent.click($("[data-imessage-delete-room]")!);
		await waitFor(() => expect(draftEntries()).toEqual([]));
		await waitFor(() => expect($('[data-imessage-thread="room:alpha"]')).toBeNull());
		expect(field()?.value ?? "").toBe("");
	});

	it("brings no text of one room into another by undo", async () => {
		await open();
		field().focus();
		fireEvent.input(field(), { target: { value: "for alpha" }, inputType: "insertText" });
		fireEvent.input(field(), { target: { value: "" }, inputType: "deleteContentBackward" });
		await select("room:beta");
		field().focus();
		for (const key of [{ metaKey: true }, { ctrlKey: true }]) fireEvent.keyDown(field(), { key: "z", ...key });
		expect(field().value).toBe("");
	});

	it("keeps the open room while the owner writes, when none was chosen and another one gets a message", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const { server } = await open(base);
		const active = () => $('[data-imessage-thread][data-active="true"]')?.getAttribute("data-imessage-thread");
		const first = active()!;
		type("half a tho");
		const other = first === "room:beta" ? "alpha" : "beta";
		const entry = server.state.relayRooms.find((item) => item.room.name === other)!;
		const now = new Date(Date.now() + 60_000).toISOString();
		const message = {
			id: "m9",
			seq: 1,
			room: other,
			from: { kind: "web" as const },
			text: "news",
			mentions: [],
			notified: [],
			urgent: false,
			hops: 0,
			at: now,
		};
		Object.assign(entry.room, { updatedAt: now, lastMessage: message });
		entry.messages.push(message);
		await act(() => vi.advanceTimersByTimeAsync(12_000));
		await waitFor(() => expect($(`[data-imessage-thread="room:${other}"]`)?.textContent).toContain("news"));
		expect([active(), field().value]).toEqual([first, "half a tho"]);
	});
});

describe("a reply typed in the inspector", () => {
	const field = () => $<HTMLTextAreaElement>("[data-inspector-room-input]")!;
	const type = (value: string) => fireEvent.change(field(), { target: { value } });
	const row = () => $("[data-highlights-chatroom=alpha]")!;
	const inner = (async (input: RequestInfo | URL) =>
		String(input).includes("/relay/rooms/alpha") ? reply(room("alpha")) : reply({ items: [], scopes: [], notes: [] })) as typeof fetch;
	const open = () => {
		const gate = gated(inner);
		const api = new PikaApi("", gate.fetchImpl);
		const drafts = createMemoryMessageDrafts();
		const card = (agentId: string) => (
			<ApiContext.Provider value={api}>
				<MessageDraftsContext.Provider value={drafts}>
					<FloatingHighlightsCard
						open
						onClose={() => {}}
						streamTarget={{ nodeId: "n", agentId } as never}
						chatrooms={[{ room: "alpha", unread: 0, peerCount: 1 }]}
						onSelectChatroom={() => {}}
					/>
				</MessageDraftsContext.Provider>
			</ApiContext.Provider>
		);
		const { rerender } = render(card("a1"));
		fireEvent.click($('[data-highlights-summary="chatrooms"]')!);
		fireEvent.click(row());
		return { ...gate, drafts, show: (agentId: string) => rerender(card(agentId)) };
	};

	it("is there again after another agent was shown, and the row of its room says Draft", () => {
		const { show } = open();
		type("half a reply");
		show("a2");
		fireEvent.click($('[data-highlights-summary="chatrooms"]')!);
		expect(row().textContent).toContain("Draft");
		fireEvent.click(row());
		expect(field().value).toBe("half a reply");
	});

	it("stays as far as it was typed during the send", async () => {
		const { sent, answer } = open();
		type("one");
		fireEvent.click($("[data-inspector-room-send]")!);
		type("two");
		await answer();
		expect([sent.map((item) => item.text), field().value]).toEqual([["one"], "two"]);
	});

	it("goes when it was taken after another agent was shown, and comes back when it was refused", async () => {
		const { show, answer } = open();
		type("one");
		fireEvent.click($("[data-inspector-room-send]")!);
		show("a2");
		await answer();
		fireEvent.click($('[data-highlights-summary="chatrooms"]')!);
		fireEvent.click(row());
		expect(field().value).toBe("");
		type("two");
		fireEvent.click($("[data-inspector-room-send]")!);
		show("a1");
		await answer(reply({ error: "no" }, 500));
		fireEvent.click($('[data-highlights-summary="chatrooms"]')!);
		fireEvent.click(row());
		expect(field().value).toBe("two");
	});

	it("keeps the lines of a draft from the full view", () => {
		const { drafts, show } = open();
		show("a2");
		act(() => drafts.field({ node: "__relay__", conversation: "room:alpha" }).write("one\ntwo", []));
		fireEvent.click($('[data-highlights-summary="chatrooms"]')!);
		fireEvent.click(row());
		expect(field().value).toBe("one\ntwo");
	});

	it("goes with Enter, but not while an input method composes", async () => {
		const { sent } = open();
		fireEvent.compositionStart(field());
		type("zhong");
		fireEvent.keyDown(field(), { key: "Enter", keyCode: 229 });
		fireEvent.submit(field().closest("form")!);
		expect(sent).toHaveLength(0);
		type("中");
		fireEvent.compositionEnd(field(), { data: "中" });
		fireEvent.keyDown(field(), { key: "Enter", keyCode: 13 });
		await waitFor(() => expect(sent.map((item) => item.text)).toEqual(["中"]));
	});
});
