/** What is typed for a room or a session stays with it, and only what was sent goes. */
import { createMemoryDevice, isValidEntry, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiContext, PikaApi } from "../src/lib/api";
import { createMemoryMessageDrafts, MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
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

	it("keeps what is typed during the send, and gives a refused message back after it", async () => {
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
		expect(field().value).toBe("three");
		type("");
		await waitFor(() => expect(field().value).toBe("two"));
	});

	it("does not lose a message that is refused while the next one is written", async () => {
		const { answer } = await open();
		type("one");
		fireEvent.click($("[data-imessage-urgent]")!);
		fireEvent.click($("[data-imessage-send]")!);
		act(() => field().focus());
		type("two");
		await answer(reply({ error: "no" }, 500));
		// Not under the hands of the owner: neither its text nor what was set for it.
		expect([field().value, $("[data-imessage-urgent]")!.getAttribute("aria-pressed")]).toEqual(["two", "false"]);
		type("two more");
		act(() => field().blur());
		expect([field().value, $("[data-imessage-urgent]")!.getAttribute("aria-pressed")]).toEqual(["two more", "false"]);
		act(() => field().focus());
		type("");
		expect([field().value, $("[data-imessage-urgent]")!.getAttribute("aria-pressed")]).toEqual(["one", "true"]);
	});

	it("keeps Urgent and Notify in their own room", async () => {
		await open();
		fireEvent.click($("[data-imessage-urgent]")!);
		const pressed = () => $("[data-imessage-urgent]")!.getAttribute("aria-pressed");
		expect(pressed()).toBe("true");
		await select("room:beta");
		expect(pressed()).toBe("false");
		await select("room:alpha");
		expect(pressed()).toBe("true");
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
		fireEvent.click($("[data-imessage-room-menu]")!);
		fireEvent.click(await waitFor(() => $("[data-imessage-delete-room-ask]")!));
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
		const row = $(`[data-imessage-thread="room:${other}"]`)!;
		await waitFor(() => expect(row.title || row.getAttribute("data-tip")).toContain("news"));
		expect([active(), field().value]).toEqual([first, "half a tho"]);
	});
});

describe("documents in a draft", () => {
	const A = "doc_AAAAAAAAAAAAAAAAAAAAAA";
	const B = "doc_BBBBBBBBBBBBBBBBBBBBBB";
	const field = () => $<HTMLTextAreaElement>("[data-imessage-input]")!;
	const type = (value: string) => fireEvent.change(field(), { target: { value } });
	const chips = () => [...document.querySelectorAll("[data-document-chip]")].map((chip) => chip.getAttribute("data-document-chip"));
	/** True when the field took the text itself. */
	const paste = (text: string) => fireEvent.paste(field(), { clipboardData: { getData: () => text } });
	const send = () => $<HTMLButtonElement>("[data-imessage-send]")!;
	const open = async (path = "/workspace/chatrooms/alpha", features = ["relay", "documents"]) => {
		const server = createFakeServer({
			online: [onlineSession("s-web", { name: "Frontend" })],
			relayRooms: [room("alpha"), room("beta")],
			features,
		});
		const withDocuments = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const id = /\/api\/v1\/documents\/(doc_[A-Za-z0-9_-]{22})$/.exec(String(input))?.[1];
			if (!id) return server.fetch(input, init);
			return reply({ id, type: "text", title: `Title ${id[4]}`, createdAt: 1, updatedAt: 2, openThreads: 0 });
		}) as typeof fetch;
		const gate = gated(withDocuments);
		const view = renderApp(path, gate.fetchImpl);
		await waitFor(() => expect(field()).toBeTruthy(), firstRender);
		return { ...gate, view };
	};

	it("become a chip when a link or an id is pasted alone, and stay text otherwise", async () => {
		await open();
		await waitFor(() => expect($("[data-attach-document]")).toBeTruthy());
		expect(paste(`${window.location.origin}/workspace/documents/${A}`)).toBe(false);
		await waitFor(() => expect($("[data-document-chip]")?.textContent).toBe("Title A"));
		expect(paste(` ${B}\n`)).toBe(false);
		paste(A);
		expect([chips(), field().value]).toEqual([[A, B], ""]);
		expect(paste(`See ${A}`)).toBe(true);
		expect(paste(`https://other.example/workspace/documents/${A}`)).toBe(true);
		fireEvent.click($(`[data-document-chip="${A}"] button`)!);
		expect(chips()).toEqual([B]);
	});

	it("are a draft without a word, which survives a reload and is sent", async () => {
		const first = await open();
		await waitFor(() => expect($("[data-attach-document]")).toBeTruthy());
		expect(send().disabled).toBe(true);
		paste(A);
		expect(send().disabled).toBe(false);
		await waitFor(() => expect($('[data-imessage-thread="room:alpha"]')?.textContent).toContain("Draft"));
		first.view.unmount();
		const { sent, answer } = await open();
		await waitFor(() => expect(chips()).toEqual([A]));
		fireEvent.click(send());
		await answer();
		expect(sent.map((item) => item.text)).toEqual([A]);
		await waitFor(() => expect([chips(), draftEntries()]).toEqual([[], []]));
	});

	it("go at the end of the text, each on its line, and come back when the message is refused", async () => {
		const { sent, answer } = await open();
		await waitFor(() => expect($("[data-attach-document]")).toBeTruthy());
		type("Please read");
		paste(A);
		paste(B);
		fireEvent.click(send());
		expect([chips(), field().value]).toEqual([[], ""]);
		await answer(reply({ error: "no" }, 500));
		await waitFor(() => expect([chips(), field().value]).toEqual([[A, B], "Please read"]));

		fireEvent.click(send());
		await answer(reply({ error: "no" }, 500));
		await waitFor(() => expect(chips()).toEqual([A, B]));
		fireEvent.click($(`[data-document-chip="${B}"] button`)!);
		fireEvent.click(send());
		await answer();
		expect(sent.map((item) => item.text)).toEqual([`Please read\n${A}\n${B}`, `Please read\n${A}\n${B}`, `Please read\n${A}`]);
		// The same message keeps its id, and one with other documents is another message.
		const ids = sent.map((item) => item.id);
		expect([ids[1] === ids[0], ids[2] === ids[0]]).toEqual([true, false]);
	});

	it("do not join those of a message that was refused meanwhile, which come back after them", async () => {
		const { answer } = await open();
		await waitFor(() => expect($("[data-attach-document]")).toBeTruthy());
		paste(A);
		fireEvent.click(send());
		paste(B);
		await answer(reply({ error: "no" }, 500));
		expect(chips()).toEqual([B]);
		fireEvent.click($(`[data-document-chip="${B}"] button`)!);
		await waitFor(() => expect(chips()).toEqual([A]));
	});

	it("work in a direct message, and count toward the limit", async () => {
		const { sent, answer } = await open("/workspace/chatrooms?dm=s-web");
		await waitFor(() => expect($("[data-attach-document]")).toBeTruthy());
		type("x".repeat(32 * 1024 - 10));
		expect(send().disabled).toBe(false);
		paste(A);
		expect(send().disabled).toBe(true);
		type("Look");
		fireEvent.click(send());
		await answer();
		expect([sent[0]!.to, sent[0]!.text]).toEqual(["s-web", `Look\n${A}`]);
	});

	it("are not offered by a server without them", async () => {
		await open("/chatrooms/alpha", ["relay"]);
		expect([paste(A), $("[data-attach-document]")]).toEqual([true, null]);
	});
});

describe("a refused message that is tried again", () => {
	const ALPHA = { node: "__relay__", conversation: "room:alpha" };
	const NO_CHIPS = new Set<string>();
	const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

	it.each([
		{ when: "before the device has the try", wait: async () => {} },
		{ when: "after that", wait: settled },
	])("stays apart from what is typed in the same moment, and refused $when", async ({ wait }) => {
		const drafts = new MessageDrafts(new Outbox(createMemoryDevice(), { openThrottleMs: 0, beforeUnload: false }));
		await drafts.ready(ALPHA);
		const field = drafts.field(ALPHA);
		const first = field.send("first", [], NO_CHIPS, { meta: { urgent: true } });
		await settled();
		first.failed();
		await settled();
		expect(field.read()).toMatchObject({ text: "first", meta: { urgent: true } });
		const again = field.send("first", [], NO_CHIPS, { meta: { urgent: true } });
		expect(again.id).toBe(first.id);
		field.write("second", []);
		await wait();
		again.failed();
		await settled();
		expect([field.read().text, field.read().meta, [...drafts.waiting(ALPHA)]]).toEqual(["second", undefined, [first.id]]);
		field.write("", []);
		await settled();
		expect(field.read()).toMatchObject({ text: "first", meta: { urgent: true } });
		expect(drafts.waiting(ALPHA).size).toBe(0);
		drafts.dispose();
	});
});

describe("a message that is refused while the next one is written", () => {
	const A = "doc_AAAAAAAAAAAAAAAAAAAAAA";
	const B = "doc_BBBBBBBBBBBBBBBBBBBBBB";
	const field = () => $<HTMLTextAreaElement>("[data-imessage-input]")!;
	const type = (value: string) => fireEvent.change(field(), { target: { value } });
	const paste = (text: string) => fireEvent.paste(field(), { clipboardData: { getData: () => text } });
	const send = () => fireEvent.keyDown(field(), { key: "Enter", metaKey: true });
	const refuse = () => reply({ error: "no" }, 500);
	const error = () => $('[data-imessage-feedback="error"]')?.textContent ?? "";
	const WAITS = "It comes back when this one is sent or cleared.";
	/** All that the composer shows of a draft. */
	const shown = () => ({
		text: field().value,
		documents: [...document.querySelectorAll("[data-document-chip]")].map((chip) => chip.getAttribute("data-document-chip")),
		notify: $("[data-imessage-notify-count]")?.textContent ?? null,
		urgent: $("[data-imessage-urgent]")!.getAttribute("aria-pressed") === "true",
		reply: $("[data-imessage-reply-banner]")?.getAttribute("data-imessage-reply-banner") ?? null,
	});
	const plain = (text: string) => ({
		text,
		documents: [] as string[],
		notify: null as string | null,
		urgent: false,
		reply: null as string | null,
	});
	const WHOLE = { text: "first", documents: [A], notify: "1", urgent: true, reply: "r1" };
	const said = (id: string, seq: number, sessionId = "s-web") => ({
		id,
		seq,
		room: "alpha",
		from: { kind: "agent" as const, sessionId, name: "Milo" },
		text: `Said ${id}`,
		mentions: [],
		notified: [],
		urgent: false,
		hops: 0,
		at,
	});
	const open = async (path = "/workspace/chatrooms/alpha") => {
		const alpha = { ...room("alpha"), messages: [said("r1", 1), said("r2", 2)] };
		const server = createFakeServer({
			online: [onlineSession("s-web", { name: "Frontend" })],
			relayRooms: [alpha, room("beta")] as never,
			relayEvents: [relayEvent("r1", 60_000, { from: { kind: "web" }, to: { sessionId: "s-web", name: "Frontend" }, text: "Ping" })],
			features: ["relay", "documents"],
		});
		const gate = gated((async (input: RequestInfo | URL, init?: RequestInit) => {
			const id = /\/api\/v1\/documents\/(doc_[A-Za-z0-9_-]{22})$/.exec(String(input))?.[1];
			return id ? reply({ id, type: "text", title: id, createdAt: 1, updatedAt: 2, openThreads: 0 }) : server.fetch(input, init);
		}) as typeof fetch);
		const view = renderApp(path, gate.fetchImpl);
		await waitFor(() => expect(field()).toBeTruthy(), firstRender);
		await waitFor(() => expect($("[data-attach-document]")).toBeTruthy());
		return { ...gate, view };
	};
	const answerTo = async (id: string) => fireEvent.click(await waitFor(() => $(`[data-imessage-reply="${id}"]`)!));
	const notifyAll = async () => {
		fireEvent.click($("[data-imessage-notify-trigger]")!);
		fireEvent.click(await waitFor(() => $('[data-imessage-notify-chip="all"]')!));
		fireEvent.click($("[data-imessage-notify-trigger]")!);
	};
	/** The first message with everything that can be set for one. */
	const writeWhole = async () => {
		await answerTo("r1");
		type("first");
		paste(A);
		await notifyAll();
		fireEvent.click($("[data-imessage-urgent]")!);
		expect(shown()).toEqual(WHOLE);
	};

	it("leaves nothing of itself in the next one, and comes back whole after it", async () => {
		const { sent, answer } = await open();
		await writeWhole();
		send();
		expect(shown()).toEqual(plain(""));
		act(() => field().focus());
		type("secon");
		await answer(refuse());
		expect(error()).toContain(WAITS);
		type("second");
		expect(shown()).toEqual(plain("second"));
		send();
		expect(shown()).toEqual(WHOLE);
		await answer();
		expect(sent[1]).toEqual({ id: expect.any(String), room: "alpha", text: "second", urgent: false });
		expect([shown(), error()]).toEqual([WHOLE, ""]);
		send();
		await answer();
		// The same message, so it has the id of the first try.
		expect(sent[2]).toEqual(sent[0]);
		expect(sent[2]).toMatchObject({ text: `first\n${A}`, mentions: ["all"], urgent: true, replyTo: "r1" });
		await waitFor(() => expect([shown(), draftEntries()]).toEqual([plain(""), []]));
	});

	it("leaves the next one what was set for that, also before it has a word", async () => {
		const { sent, answer } = await open();
		await writeWhole();
		send();
		await answerTo("r2");
		paste(B);
		await answer(refuse());
		const next = { ...plain(""), documents: [B], reply: "r2" };
		expect(shown()).toEqual(next);
		type("second");
		expect(shown()).toEqual({ ...next, text: "second" });
		send();
		await answer();
		expect(sent[1]).toEqual({ id: expect.any(String), room: "alpha", text: `second\n${B}`, urgent: false, replyTo: "r2" });
		expect(shown()).toEqual(WHOLE);
	});

	it("keeps its reply and its id when the next one answers the same message", async () => {
		const { sent, answer } = await open();
		await writeWhole();
		send();
		await answerTo("r1");
		type("second");
		await answer(refuse());
		expect(shown()).toEqual({ ...plain("second"), reply: "r1" });
		send();
		expect(shown()).toEqual(WHOLE);
		await answer();
		expect(sent[1]).toEqual({ id: expect.any(String), room: "alpha", text: "second", urgent: false, replyTo: "r1" });
		expect(shown()).toEqual(WHOLE);
		send();
		await answer();
		expect(sent[2]).toEqual(sent[0]);
		expect(sent[2]).toMatchObject({ replyTo: "r1" });
		await waitFor(() => expect([shown(), draftEntries()]).toEqual([plain(""), []]));
	});

	it("keeps its reply and its id in a direct message too", async () => {
		const { sent, answer } = await open("/workspace/chatrooms?dm=s-web");
		await answerTo("r1");
		type("first");
		send();
		await answerTo("r1");
		type("second");
		await answer(refuse());
		send();
		const first = { ...plain("first"), reply: "r1" };
		expect(shown()).toEqual(first);
		await answer();
		expect(sent[1]).toEqual({ id: expect.any(String), to: "s-web", text: "second", urgent: false, replyTo: "r1" });
		expect(shown()).toEqual(first);
		send();
		await answer();
		expect(sent[2]).toEqual(sent[0]);
		expect(sent[2]).toMatchObject({ replyTo: "r1" });
		await waitFor(() => expect([shown(), draftEntries()]).toEqual([plain(""), []]));
	});

	it.each([
		{ where: "a room", path: "/workspace/chatrooms/alpha" },
		{ where: "a direct message", path: "/workspace/chatrooms?dm=s-web" },
	])("takes its reply along when it is sent in $where, and leaves one chosen meanwhile", async ({ path }) => {
		const { sent, answer } = await open(path);
		await answerTo("r1");
		type("first");
		send();
		expect(shown()).toEqual(plain(""));
		await answer();
		expect(shown()).toEqual(plain(""));
		await answerTo("r1");
		type("second");
		send();
		await answerTo("r1");
		await answer();
		expect(shown()).toEqual({ ...plain(""), reply: "r1" });
		type("third");
		send();
		await answer();
		expect(sent.map((item) => [item.text, item.replyTo])).toEqual([
			["first", "r1"],
			["second", "r1"],
			["third", "r1"],
		]);
		await waitFor(() => expect([shown(), draftEntries()]).toEqual([plain(""), []]));
	});

	it("comes back whole when the next one is cleared, and the error says so until then", async () => {
		const { answer } = await open();
		await writeWhole();
		send();
		act(() => field().focus());
		type("second");
		fireEvent.click($("[data-imessage-urgent]")!);
		await answer(refuse());
		expect($('[data-imessage-thread="room:alpha"]')?.textContent).toContain("Draft");
		type("");
		expect(shown()).toEqual({ ...plain(""), urgent: true });
		expect(error()).toContain(WAITS);
		fireEvent.click($("[data-imessage-urgent]")!);
		expect(shown()).toEqual(WHOLE);
		expect(error()).not.toBe("");
		expect(error()).not.toContain(WAITS);
	});

	it("comes back whole at once into an empty field, without the promise to come back", async () => {
		const { answer } = await open();
		await writeWhole();
		send();
		act(() => field().focus());
		await answer(refuse());
		expect(shown()).toEqual(WHOLE);
		expect(error()).not.toContain(WAITS);
	});

	it("waits through a reload, and through a visit to another room", async () => {
		const first = await open();
		await writeWhole();
		send();
		type("second");
		await first.answer(refuse());
		const go = async (key: string) => {
			fireEvent.click($(`[data-imessage-thread="${key}"]`)!);
			await waitFor(() => expect($(`[data-imessage-thread="${key}"]`)?.getAttribute("data-active")).toBe("true"));
		};
		await go("room:beta");
		expect(shown()).toEqual(plain(""));
		await go("room:alpha");
		expect(shown()).toEqual(plain("second"));
		first.view.unmount();
		const { sent, answer } = await open();
		await waitFor(() => expect(shown()).toEqual(plain("second")));
		type("second, longer");
		expect(shown()).toEqual(plain("second, longer"));
		send();
		await answer();
		expect(sent[0]).toEqual({ id: expect.any(String), room: "alpha", text: "second, longer", urgent: false });
		await waitFor(() => expect(shown()).toEqual(WHOLE));
	});

	it("does not disturb an input method, and comes back when that leaves nothing", async () => {
		const { answer } = await open();
		await writeWhole();
		send();
		act(() => field().focus());
		fireEvent.compositionStart(field());
		await answer(refuse());
		expect(shown()).toEqual(plain(""));
		type("zhong");
		expect(shown()).toEqual(plain("zhong"));
		type("");
		expect(shown()).toEqual(plain(""));
		fireEvent.compositionEnd(field(), { data: "" });
		expect(shown()).toEqual(WHOLE);
	});

	it("is not touched by what is typed while it is tried again", async () => {
		const { sent, answer } = await open();
		await writeWhole();
		send();
		await answer(refuse());
		send();
		type("second");
		await answer(refuse());
		expect(shown()).toEqual(plain("second"));
		type("");
		expect(shown()).toEqual(WHOLE);
		send();
		await answer();
		expect([sent[1], sent[2]]).toEqual([sent[0], sent[0]]);
		await waitFor(() => expect([shown(), draftEntries()]).toEqual([plain(""), []]));
	});

	it("waits its turn when more than one was refused", async () => {
		const { sent, answer } = await open();
		type("one");
		send();
		type("two");
		await answer(refuse());
		send();
		expect(shown()).toEqual(plain("one"));
		await answer(refuse());
		expect(shown()).toEqual(plain("one"));
		expect(error()).toContain(WAITS);
		send();
		expect(shown()).toEqual(plain("two"));
		await answer();
		send();
		await answer();
		expect(sent.map((item) => item.text)).toEqual(["one", "two", "one", "two"]);
		await waitFor(() => expect([shown(), draftEntries()]).toEqual([plain(""), []]));
	});

	it("keeps apart from the next one in a direct message too", async () => {
		const { sent, answer } = await open("/workspace/chatrooms?dm=s-web");
		await answerTo("r1");
		type("first");
		paste(A);
		fireEvent.click($("[data-imessage-urgent]")!);
		const whole = { ...WHOLE, notify: null };
		expect(shown()).toEqual(whole);
		send();
		type("secon");
		await answer(refuse());
		type("second");
		send();
		await answer();
		expect(sent[1]).toEqual({ id: expect.any(String), to: "s-web", text: "second", urgent: false });
		expect(shown()).toEqual(whole);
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

	const A = "doc_AAAAAAAAAAAAAAAAAAAAAA";
	const B = "doc_BBBBBBBBBBBBBBBBBBBBBB";
	const extras = () => $("[data-inspector-draft-extras]")?.textContent ?? null;
	const notify = () =>
		[...document.querySelectorAll('[data-inspector-notify-bar] [aria-pressed="true"]')].map((chip) => chip.textContent?.trim());
	const submit = () => $<HTMLButtonElement>("[data-inspector-room-send]")!;
	const WHOLE = { mentions: ["s-web"], urgent: true, replyTo: { id: "r1", text: "Said", sender: "Milo" }, documents: [A, B] };
	const fromFullView = async (text: string, meta: object) => {
		const view = open();
		const draft = view.drafts.field({ node: "__relay__", conversation: "room:alpha" });
		await waitFor(() => expect($("[data-inspector-notify-bar]")).toBeTruthy());
		expect(extras()).toBeNull();
		act(() => draft.write(text, [], meta));
		return { ...view, kept: () => view.drafts.field({ node: "__relay__", conversation: "room:alpha" }).read() };
	};

	it("is sent whole with what the full view set for it, and leaves nothing behind", async () => {
		const { drafts, sent, answer, kept } = await fromFullView("Look", WHOLE);
		expect([extras(), notify()]).toEqual(["2 documents attached · Urgent · Reply to Milo", ["Frontend"]]);
		fireEvent.click(submit());
		expect([field().value, extras(), notify()]).toEqual(["", null, []]);
		await answer();
		expect(sent).toEqual([
			{ id: expect.any(String), room: "alpha", text: `Look\n${A}\n${B}`, mentions: ["s-web"], urgent: true, replyTo: "r1" },
		]);
		await waitFor(() => expect(drafts.has({ node: "__relay__", conversation: "room:alpha" })).toBe(false));
		expect([kept().text, kept().meta, extras(), notify()]).toEqual(["", undefined, null, []]);
	});

	it("comes back with all of it when it was refused, and keeps its id", async () => {
		const { sent, answer, kept } = await fromFullView("Look", WHOLE);
		fireEvent.click(submit());
		await answer(reply({ error: "no" }, 500));
		expect([field().value, extras(), notify()]).toEqual(["Look", "2 documents attached · Urgent · Reply to Milo", ["Frontend"]]);
		expect([kept().text, kept().meta]).toEqual(["Look", WHOLE]);
		fireEvent.click(submit());
		await waitFor(() => expect(sent).toHaveLength(2));
		expect(sent[1]).toEqual(sent[0]);
	});

	it("can be a document alone", async () => {
		const { sent, answer } = await fromFullView("", { documents: [A] });
		expect([extras(), submit().disabled]).toEqual(["1 document attached", false]);
		fireEvent.click(submit());
		await answer();
		expect(sent).toEqual([{ id: expect.any(String), room: "alpha", text: A, urgent: false }]);
		expect([extras(), submit().disabled]).toEqual([null, true]);
	});

	it("has the same Notify as the full view", async () => {
		const { kept } = await fromFullView("Look", { mentions: ["s-web"], documents: [A] });
		fireEvent.click($("[data-inspector-notify-bar] button")!);
		expect(kept().meta).toEqual({ mentions: ["all"], documents: [A] });
		fireEvent.click($("[data-inspector-notify-bar] button")!);
		expect(kept().meta).toEqual({ documents: [A] });
	});

	it("says that a refused message waits behind the one that is written", async () => {
		const { answer } = open();
		type("one");
		fireEvent.click(submit());
		type("two");
		await answer(reply({ error: "no" }, 500));
		expect(field().value).toBe("two");
		expect($("[data-inspector-room-view] form [role=alert]")?.textContent).toContain("It comes back when this one is sent or cleared.");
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
