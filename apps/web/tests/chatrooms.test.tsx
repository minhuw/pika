import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RELAY_BADGE_POLL_MS, RELAY_POLL_MS } from "../src/lib/relay";
import type { RelayRoomMember, RelayRoomMessage } from "../src/lib/types";
import { onlineSession, relayEvent, summary } from "./support/fixtures";
import { installMatchMedia } from "./support/media";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

afterEach(() => vi.useRealTimers());

type Server = ReturnType<typeof createFakeServer>;
const now = () => new Date().toISOString();
const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const click = (sel: string, root: ParentNode = document) => fireEvent.click($(sel, root)!);
const typeIn = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const expectContains = (text: string | null | undefined, parts: string[]) => {
	for (const p of parts) expect(text).toContain(p);
};
const waitSel = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) =>
	waitFor(() => {
		const el = $<T>(sel, root);
		expect(el).toBeTruthy();
		return el!;
	});
const expectMemberCount = (n: number, root: ParentNode = document) =>
	waitFor(() => expect(root.querySelectorAll("[data-imessage-room-members] li")).toHaveLength(n));
const makeMember = (sessionId: string, name: string, project = "pika", device = "mini"): RelayRoomMember => ({
	sessionId,
	device,
	name,
	project,
	state: "idle",
	online: true,
	joinedAt: now(),
});
const makeRoom = (
	name: string,
	opts: { members?: RelayRoomMember[]; messages?: RelayRoomMessage[]; representative?: string; topic?: string } = {},
) => {
	const at = now();
	const messages = opts.messages ?? [];
	return {
		room: {
			name,
			createdAt: at,
			updatedAt: at,
			messageCount: messages.length,
			members: opts.members ?? [],
			...(opts.representative ? { representative: opts.representative } : {}),
			...(opts.topic ? { topic: opts.topic } : {}),
			...(messages.length > 0 ? { lastMessage: messages.at(-1) } : {}),
		},
		messages,
	};
};
const makeRoomMsg = (id: string, text: string, opts: { seq?: number; room?: string; project?: string } = {}): RelayRoomMessage => ({
	id,
	seq: opts.seq ?? 1,
	room: opts.room ?? "ops",
	from: { kind: "session", sessionId: "s-lead", device: "mini", name: "Lead", project: opts.project ?? "pika" },
	text,
	mentions: [],
	notified: [],
	urgent: false,
	hops: 1,
	at: now(),
});
const recorded = (id: string, extra: Parameters<typeof summary>[1]) => ({ detail: summary(id, extra), turns: [], entries: [] });
const opsServer = (
	opts: Parameters<typeof makeRoom>[1] & {
		online?: ReturnType<typeof onlineSession>[];
		sessions?: ReturnType<typeof recorded>[];
		handles?: Record<string, string>;
	} = {},
) => {
	const { online, sessions, handles, ...roomOpts } = opts;
	return createFakeServer({ online, sessions, handles, relayRooms: [makeRoom("ops", roomOpts)] });
};
const expectLastPost = (server: Server, path: string, body: unknown) =>
	expect(server.mutations.at(-1)).toEqual({ method: "POST", path: `/api/v1/relay/${path}`, body, json: true });

async function openChat(path: string, server: Server, title?: string): Promise<HTMLElement> {
	renderApp(path, server.fetch);
	return waitFor(() => {
		const root = $("[data-imessage]");
		expect(root).toBeTruthy();
		if (title) expect($("[data-imessage-active-title]", root!)?.textContent).toBe(title);
		return root!;
	}, firstRender);
}

function sendMsg(root: ParentNode, text: string, via: "click" | "ctrl" | "meta" = "click") {
	const input = $<HTMLTextAreaElement>("[data-imessage-input]", root)!;
	typeIn(input, text);
	if (via === "click") click("[data-imessage-send]", root);
	else fireEvent.keyDown(input, { key: "Enter", ...(via === "ctrl" ? { ctrlKey: true } : { metaKey: true }) });
	return input;
}

async function expectChatroomsNavCurrent(expected: string) {
	const more = within(await screen.findByRole("navigation", { name: "Main" })).getByRole("button", { name: "More" });
	expect(more.getAttribute("aria-current")).toBe("true");
	fireEvent.click(more);
	const item = await screen.findByRole("menuitem", { name: "Chatrooms" });
	expect(item.getAttribute("aria-current")).toBe(expected);
	return item;
}

describe("chatrooms page", () => {
	it("marks Chatrooms current in the band on /chatrooms and /chatrooms/:room, and pauses the band's slow poll", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = opsServer({ online: [onlineSession("s-a", { name: "Alpha" })] });
		const first = renderApp("/chatrooms", server.fetch);
		fireEvent.keyDown(await expectChatroomsNavCurrent("page"), { key: "Escape" });
		await waitFor(() => expect($("[data-imessage-active-title]")?.textContent).toBe("#ops"), firstRender);
		const initialCalls = server.calls.filter((c) => c === "/api/v1/relay/sessions").length;
		await act(() => vi.advanceTimersByTimeAsync(RELAY_BADGE_POLL_MS));
		expect(server.calls.filter((c) => c === "/api/v1/relay/sessions").length).toBe(initialCalls + RELAY_BADGE_POLL_MS / RELAY_POLL_MS);
		first.unmount();
		renderApp("/chatrooms/ops", server.fetch);
		await expectChatroomsNavCurrent("true");
	});

	it("explains when relay is turned off on /chatrooms", async () => {
		renderApp("/chatrooms", createFakeServer({ features: [] }).fetch);
		expect([
			Boolean(await screen.findByRole("heading", { name: "Chatrooms", level: 1 }, firstRender)),
			Boolean(await screen.findByText("Relay is turned off on this server")),
		]).toEqual([true, true]);
	});

	it("deep-links /chatrooms/:room and /chatrooms?dm=<id>, resolving offline recorded sessions", async () => {
		const server = createFakeServer({
			sessions: [
				recorded("s-offline", { title: "Investigate memory leak", project: "pika-core", device: "studio", deviceName: "Studio Mac" }),
			],
			online: [onlineSession("s-web", { name: "Frontend", project: "pika-web" })],
			relayRooms: [makeRoom("alpha"), makeRoom("beta")],
		});
		const roomView = renderApp("/chatrooms/beta", server.fetch);
		await waitFor(() => expect($("[data-imessage-active-title]")?.textContent).toBe("#beta"), firstRender);
		roomView.unmount();

		await openChat("/chatrooms?dm=s-offline", server, "Investigate memory leak");
		expectContains($("[data-imessage-active-title]")!.parentElement!.title, ["pika-core", "Studio Mac"]);
		click("[data-imessage-room-menu]");
		expect((await waitSel("[data-imessage-open-session]")).getAttribute("href")).toBe("/s/s-offline");
	});

	it("lays room rows out as one 28 px line across the sidebar, with the preview in the tooltip", async () => {
		const server = createFakeServer({
			relayRooms: [
				makeRoom("ops", { messages: [makeRoomMsg("m-preview", "happy and will report back in this room once clippy is green")] }),
			],
		});
		const messenger = await openChat("/chatrooms/ops", server, "#ops");
		const row = messenger.querySelector<HTMLElement>('[data-imessage-thread="room:ops"]')!;
		const classes = row.className.split(/\s+/);
		expect(classes).toEqual(expect.arrayContaining(["flex", "h-7", "w-full"]));
		expect(classes).not.toContain("inline-flex");
		expect(row.textContent).not.toContain("happy");
		expect(row.title).toContain("happy and will report back");
	});

	it("hides zero-message online sessions by default, starts 1:1 DMs via the Message an agent picker, supports room creation, topic editing & clearing, and @mention notifications", async () => {
		const server = createFakeServer({
			online: [
				onlineSession("s-backend", { name: "Backend", project: "pika-server", deviceName: "Studio Mac" }),
				onlineSession("s-web", { name: "Frontend", project: "pika-web", device: "laptop", deviceName: "MacBook" }),
			],
		});
		const messenger = await openChat("/chatrooms", server);
		// Zero-message online agents do not clutter the resting sidebar.
		await waitSel("[data-imessage-empty-canvas]", messenger);
		expect($('[data-imessage-thread="dm:s-web"]', messenger)).toBeNull();
		expect($('[data-imessage-thread="dm:s-backend"]', messenger)).toBeNull();

		// Pick an online session via the Message an agent picker to open a direct relay thread.
		click("[data-imessage-new-dm]", messenger);
		const picker = screen.getByRole("dialog", { name: "Message an agent" });
		fireEvent.click(await waitSel('[data-imessage-pick-session="s-web"]', picker));
		await waitFor(() => expect($("[data-imessage-active-title]", messenger)?.textContent).toBe("Frontend"));

		sendMsg(messenger, "Check the CSS tokens.", "ctrl");
		await waitFor(() =>
			expectLastPost(server, "messages", { id: expect.stringMatching(/^msg_/), to: "s-web", text: "Check the CSS tokens.", urgent: false }),
		);
		await waitFor(() => expect($("[data-imessage-bubble]", messenger)?.textContent).toContain("Check the CSS tokens."));
		// Once a relay message exists, the DM stays visible in the Direct section.
		expect($('[data-imessage-thread="dm:s-web"]', messenger)).toBeTruthy();

		click("[data-imessage-new-room]", messenger);
		const form = $("[data-imessage-room-form]", screen.getByRole("dialog", { name: "New room" }))!;
		typeIn(within(form).getByLabelText("Room name"), "#auth-sync");
		typeIn(within(form).getByLabelText("Topic (optional)"), "Sync token schema across repos");
		for (const cb of within(form).getAllByRole("checkbox")) fireEvent.click(cb);
		fireEvent.click(within(form).getByRole("button", { name: "Create room" }));
		await waitFor(() => expect($("[data-imessage-active-title]", messenger)?.textContent).toBe("#auth-sync"));
		expect($("[data-imessage-topic]", messenger)?.textContent).toBe("Sync token schema across repos");

		const setTopic = async (next: string) => {
			click("[data-imessage-room-menu]", messenger);
			fireEvent.click(await waitSel("[data-imessage-edit-topic]"));
			const input = screen.getByLabelText("Room topic") as HTMLInputElement;
			const prev = input.value;
			typeIn(input, next);
			fireEvent.submit(input.closest("form")!);
			return prev;
		};
		expect(await setTopic("Updated auth contract")).toBe("Sync token schema across repos");
		await waitFor(() => expect($("[data-imessage-topic]", messenger)?.textContent).toBe("Updated auth contract"));
		expectLastPost(server, "rooms", { name: "auth-sync", topic: "Updated auth contract" });

		await setTopic("   ");
		await waitFor(() => expect($("[data-imessage-topic]", messenger)).toBeNull());
		expectLastPost(server, "rooms", { name: "auth-sync", topic: null });

		sendMsg(messenger, "Shared schema v2 draft.", "meta");
		await waitFor(() => expect($("[data-imessage-stream]", messenger)?.textContent).toContain("Shared schema v2 draft."));
		expect([$("[data-notified]", messenger), $("[data-imessage-feedback]", messenger)]).toEqual([null, null]);

		click("[data-imessage-notify-trigger]", messenger);
		click('[data-imessage-notify-chip="s-web"]', document);
		sendMsg(messenger, "Please update the client types.");
		await waitFor(() => expect($("[data-imessage-stream]", messenger)?.textContent).toContain("Notified Frontend"));
		expectLastPost(server, "messages", {
			id: expect.stringMatching(/^msg_/),
			room: "auth-sync",
			text: "Please update the client types.",
			mentions: ["s-web"],
			urgent: false,
		});
	});

	it("keeps an Edit topic click made as soon as a new room shows", async () => {
		const server = createFakeServer({ online: [onlineSession("s-web", { name: "Frontend", project: "pika-web" })] });
		const messenger = await openChat("/chatrooms?dm=s-web", server, "Frontend");
		click("[data-imessage-new-room]", messenger);
		const form = $("[data-imessage-room-form]", screen.getByRole("dialog", { name: "New room" }))!;
		typeIn(within(form).getByLabelText("Room name"), "#auth-sync");
		typeIn(within(form).getByLabelText("Topic (optional)"), "Sync token schema");
		let opened = false;
		const clicked = new Promise<void>((resolve) => {
			const observer = new MutationObserver(() => {
				if ($("[data-imessage-active-title]", messenger)?.textContent !== "#auth-sync") return;
				const edit = $<HTMLButtonElement>("[data-imessage-edit-topic]");
				if (!edit) {
					if (!opened) fireEvent.click($("[data-imessage-room-menu]", messenger)!);
					opened = true;
					return;
				}
				observer.disconnect();
				fireEvent.click(edit);
				resolve();
			});
			observer.observe(document.body, { subtree: true, childList: true, characterData: true });
		});
		fireEvent.click(within(form).getByRole("button", { name: "Create room" }));
		await clicked;
		expect((screen.getByLabelText("Room topic") as HTMLInputElement).value).toBe("Sync token schema");
	});

	it("supports replyTo threading from the stream into the composer and renders inline reply context", async () => {
		const server = opsServer({
			online: [onlineSession("s-lead", { name: "Lead", project: "pika" })],
			members: [makeMember("s-lead", "Lead")],
			messages: [makeRoomMsg("msg-parent-12345678", "Can we deploy v1.4 tonight?")],
		});
		renderApp("/chatrooms/ops", server.fetch);
		fireEvent.click(await waitSel('[data-imessage-reply="msg-parent-12345678"]'));
		expectContains($('[data-imessage-reply-banner="msg-parent-12345678"]')?.textContent, ["Lead", "Can we deploy v1.4 tonight?"]);
		expect(document.activeElement).toBe($("[data-imessage-input]"));

		sendMsg(document, "Yes, green across CI.");
		await waitFor(() =>
			expectLastPost(server, "messages", {
				id: expect.stringMatching(/^msg_/),
				room: "ops",
				text: "Yes, green across CI.",
				urgent: false,
				replyTo: "msg-parent-12345678",
			}),
		);
		await waitFor(() => expect($("[data-imessage-reply-banner]")).toBeNull());
		// Neither comes back when its draft goes from the device, though the field has the focus.
		await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
		expect([$("[data-imessage-reply-banner]"), $<HTMLTextAreaElement>("[data-imessage-input]")!.value]).toEqual([null, ""]);

		const replyContext = await waitSel('[data-imessage-reply-context="msg-parent-12345678"]');
		expectContains(replyContext.textContent, ["replying to", "Lead"]);
		fireEvent.click(within(replyContext).getByRole("button"));
		expect($('[data-imessage-bubble="msg-parent-12345678"]')?.hasAttribute("data-highlighted")).toBe(true);
	});

	it("completes @mentions inline with keyboard navigation and click", async () => {
		const server = opsServer({
			online: [
				onlineSession("s-lead", { name: "Lead", project: "pika-server" }),
				onlineSession("s-web", { name: "Frontend", project: "pika-web" }),
			],
			handles: { "s-lead": "Milo", "s-web": "Nora" },
			members: [makeMember("s-lead", "Lead", "pika-server"), makeMember("s-web", "Frontend", "pika-web", "laptop")],
		});
		renderApp("/chatrooms/ops", server.fetch);
		const input = await waitFor(() => {
			const node = $<HTMLTextAreaElement>("[data-imessage-input]");
			expect(node?.placeholder).toContain("#ops");
			return node!;
		});
		typeIn(input, "Ping @");
		expect(
			within(await screen.findByRole("listbox", { name: "Mention a room member" }))
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual(["MiloLead", "NoraFrontend", "EveryoneAll 2 agents. Never wakes Bots@all"]);
		for (const key of ["ArrowDown", "Enter"]) fireEvent.keyDown(input, { key });
		expect([input.value, screen.queryByRole("listbox", { name: "Mention a room member" }), server.mutations]).toEqual([
			"Ping @Nora ",
			null,
			[],
		]);

		typeIn(input, "Ping @Nora and @Le");
		expect(within(await screen.findByRole("listbox", { name: "Mention a room member" })).getAllByRole("option")).toHaveLength(1);
		fireEvent.keyDown(input, { key: "Escape" });
		expect(screen.queryByRole("listbox", { name: "Mention a room member" })).toBeNull();

		typeIn(input, "Ping @Nora and @L");
		click('[data-imessage-mention-option="Milo"]');
		expect(input.value).toBe("Ping @Nora and @Milo ");
	});

	it("manages members, offline recorded sessions, and room representatives in the right rail", async () => {
		const server = opsServer({
			sessions: [recorded("s-recorded", { title: "Audit SQLite migrations", project: "pika-db" })],
			online: [onlineSession("s-lead", { name: "Lead" }), onlineSession("s-web", { name: "Frontend" })],
			members: [makeMember("s-lead", "Lead"), makeMember("s-web", "Frontend")],
			representative: "s-lead",
		});
		const messenger = await openChat("/chatrooms/ops", server, "#ops");
		const badged = (sel: string) =>
			[...document.querySelectorAll<HTMLElement>(sel)].filter((n) => $("[data-imessage-representative]", n)).map((n) => n.textContent);
		const chosen = async (sessionId: string, action: string) => {
			fireEvent.contextMenu($(`[data-imessage-member="${sessionId}"]`)!, { clientX: 10, clientY: 10 });
			fireEvent.click(await waitSel(`[data-menu-item="${action}"]`));
		};
		click("[data-imessage-notify-trigger]", messenger);
		expect(badged("[data-imessage-notify-chip]")).toEqual(["LeadRep"]);
		click("[data-imessage-notify-trigger]", messenger);

		click("[data-imessage-manage-members]", messenger);
		await expectMemberCount(2, messenger);
		expect(badged("[data-imessage-room-members] li")).toHaveLength(1);
		const badge = $("[data-imessage-room-members] [data-imessage-representative]")!;
		expect([badge.textContent, badge.title]).toEqual(["Rep", "Representative"]);

		await chosen("s-web", "represent");
		await waitFor(() => expect($('[data-imessage-member="s-web"] [data-imessage-representative]')).toBeTruthy());
		expect(badged("[data-imessage-room-members] li")).toHaveLength(1);
		expectLastPost(server, "rooms/ops/members", { sessionId: "s-web", action: "represent" });

		await chosen("s-web", "represent");
		await waitFor(() => expect($("[data-imessage-representative]")).toBeNull());
		expectLastPost(server, "rooms/ops/members", { sessionId: "s-web", action: "unrepresent" });

		await chosen("s-lead", "represent");
		await waitFor(() => expect($("[data-imessage-representative]")).toBeTruthy());
		await chosen("s-lead", "remove");
		await expectMemberCount(1, messenger);
		expect($("[data-imessage-representative]")).toBeNull();

		click("[data-imessage-add-agent]", messenger);
		fireEvent.click(await waitSel('[data-imessage-toggle-member="s-recorded"]'));
		await expectMemberCount(2, messenger);
		expectLastPost(server, "rooms/ops/members", { sessionId: "s-recorded", action: "add" });
	});

	const report = [
		"# Handoff",
		"",
		"## Summary",
		"",
		...Array.from({ length: 30 }, (_, i) => `- point ${i + 1}`),
		"",
		"```md",
		"## not a section",
		"```",
		"",
		"## Risks",
		"",
		"The final line.",
	].join("\n");
	const openLongMessage = () => {
		renderApp(
			"/chatrooms?dm=s-web",
			createFakeServer({
				online: [onlineSession("s-web", { name: "Frontend", project: "pika-web" })],
				relayEvents: [
					relayEvent("e-long", 60_000, {
						from: { kind: "session", sessionId: "s-web", device: "mini", name: "Frontend" },
						to: { sessionId: "s-b", name: "Reviewer" },
						text: report,
					}),
				],
			}).fetch,
		);
		return waitSel('[data-imessage-bubble="e-long"]');
	};

	it("previews a long message with its size and sections and expands it in place on narrow screens", async () => {
		const record = await openLongMessage();
		expectContains(record.textContent, ["42 lines", "Handoff · Summary · Risks"]);
		expect($("[data-message-body]", record)?.textContent).not.toContain("The final line.");
		const read = within(record).getByRole("button", { name: "Show all" });
		expect(read.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(read);
		expect($("[data-message-body]", record)?.textContent).toContain("The final line.");
		expect([within(record).getByRole("button", { name: "Show less" }).getAttribute("aria-expanded"), $("[data-imessage-reader]")]).toEqual([
			"true",
			null,
		]);
		// Its details are there as well, over the conversation.
		fireEvent.click($("[data-imessage-inspect]", record)!);
		const details = await screen.findByRole("dialog", { name: "Message details" });
		expect($("[data-imessage-reader-body]", details)?.textContent).toContain("The final line.");
		fireEvent.click(within(details).getByRole("button", { name: "Close reader" }));
		await waitFor(() => expect($("[data-imessage-reader]")).toBeNull());
	});

	it("opens a long message in the reader on wide screens, with sections, raw text, and close", async () => {
		const restoreMedia = installMatchMedia((q) => q.includes("min-width: 1280px"));
		try {
			const record = await openLongMessage();
			expect($("[data-imessage-inspect]", record)).toBeTruthy();
			fireEvent.click(within(record).getByRole("button", { name: "Read in full" }));
			const reader = screen.getByRole("complementary", { name: "Message reader" });
			expect(within(reader).getByRole("navigation", { name: "Sections" }).textContent).toBe("HandoffSummaryRisks");
			expect($("[data-imessage-reader-body]", reader)?.textContent).toContain("The final line.");
			fireEvent.click(within(reader).getByRole("button", { name: "Raw" }));
			expect([
				$("[data-imessage-reader] pre")?.textContent,
				within(record).getByRole("button", { name: "Close reader" }).getAttribute("aria-pressed"),
			]).toEqual([report, "true"]);
			fireEvent.click(within(reader).getByRole("button", { name: "Close reader" }));
			expect(screen.queryByRole("complementary", { name: "Message reader" })).toBeNull();
		} finally {
			restoreMedia();
		}
	});

	it("asks before deleting a room", async () => {
		const server = opsServer();
		renderApp("/chatrooms/ops", server.fetch);
		const ask = async () => {
			fireEvent.click(await waitSel("[data-imessage-room-menu]"));
			fireEvent.click(await waitSel("[data-imessage-delete-room-ask]"));
		};
		await ask();
		const dialog = screen.getByRole("alertdialog", { name: "Delete #ops?" });
		expect(dialog.textContent).toContain("Deletes #ops, its room message history, and its memory. Sessions in the room are not stopped.");
		expect(server.mutations).toEqual([]);
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("alertdialog")).toBeNull();
		await ask();
		click("[data-imessage-delete-room]");
		await waitFor(() => expect(server.mutations.map((m) => `${m.method} ${m.path}`)).toEqual(["DELETE /api/v1/relay/rooms/ops"]));
	});

	it("says plainly that a room is gone, and posting does not create it again", async () => {
		const server = opsServer();
		const messenger = await openChat("/chatrooms", server, "#ops");
		server.state.relayRooms.splice(0);
		sendMsg(messenger, "Anyone here?");
		expect([(await waitSel('[data-imessage-feedback="error"]', messenger)).textContent, server.state.relayRooms]).toEqual([
			"No such room. Create it here or with /relay join.",
			[],
		]);
	});

	it("wakes only members: a mentioned non-member is named in the feedback and is not added", async () => {
		const server = opsServer({
			online: [
				onlineSession("s-lead", { name: "Lead", project: "pika-server" }),
				onlineSession("s-bob", { name: "Bob", project: "pika-web" }),
			],
			members: [makeMember("s-lead", "Lead", "pika-server")],
		});
		const messenger = await openChat("/chatrooms/ops", server, "#ops");
		sendMsg(messenger, "@Bob can you check?");
		await waitFor(() => expect($('[data-imessage-feedback="ok"]', messenger)?.textContent).toBe("Not members: @Bob"));
		await waitFor(() => expect($("[data-imessage-bubble]", messenger)?.textContent).toContain("can you check?"));
		expect($("[data-notified]", messenger)).toBeNull();
		expect(server.state.relayRooms[0]!.room.members.map((m) => m.sessionId)).toEqual(["s-lead"]);

		click("[data-imessage-manage-members]", messenger);
		click("[data-imessage-add-agent]", messenger);
		fireEvent.click(await waitSel('[data-imessage-toggle-member="s-bob"]'));
		await expectMemberCount(2, messenger);
		expectLastPost(server, "rooms/ops/members", { sessionId: "s-bob", action: "add" });
	});

	it("filters rooms and surfaces matching online sessions during search, supports Rep quick-notify, Add by session ID, and mobile back toggle", async () => {
		const server = opsServer({
			sessions: [recorded("s-custom-id", { title: "Custom CLI session", project: "pika" })],
			online: [onlineSession("s-lead", { name: "Lead", project: "pika-server" })],
			members: [makeMember("s-lead", "Lead", "pika-server")],
			representative: "s-lead",
		});
		const messenger = await openChat("/chatrooms/ops", server, "#ops");
		// Idle online session is hidden at rest; searching surfaces it under Direct messages.
		expect($('[data-imessage-thread="dm:s-lead"]', messenger)).toBeNull();

		click("[data-imessage-search-toggle]", messenger);
		const search = await waitSel<HTMLInputElement>("[data-imessage-search]", messenger);
		typeIn(search, "lead");
		expect([
			Boolean($('[data-imessage-thread="room:ops"]', messenger)),
			Boolean($('[data-room-group="direct"] [data-imessage-thread="dm:s-lead"]', messenger)),
		]).toEqual([true, true]);

		typeIn(search, "ops");
		expect([Boolean($('[data-imessage-thread="room:ops"]', messenger)), $('[data-imessage-thread="dm:s-lead"]', messenger)]).toEqual([
			true,
			null,
		]);
		typeIn(search, "");

		click("[data-imessage-notify-trigger]", messenger);
		const repBtn = $('[data-imessage-notify-rep="s-lead"]', document)!;
		expect(repBtn.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(repBtn);
		expect(repBtn.getAttribute("aria-pressed")).toBe("true");

		click("[data-imessage-manage-members]", messenger);
		click("[data-imessage-add-agent]", messenger);
		typeIn(await screen.findByRole("searchbox", { name: "Agent to add" }), "s-custom-id");
		fireEvent.click(await waitSel("[data-imessage-pasted-session], [data-imessage-toggle-member='s-custom-id']"));
		await expectMemberCount(2, messenger);

		const rail = screen.getByLabelText("Conversation directory");
		expect(rail.classList.contains("max-md:hidden")).toBe(true);
		click("[data-imessage-back]", messenger);
		expect(rail.classList.contains("max-md:hidden")).toBe(false);
	});

	it("renders @mention chips only in plain prose and links recorded message senders", async () => {
		const text = [
			"@rhea @stackbench check `@ignored_inline` and [@ignored_link](https://example.com) or ops@example.com.",
			"",
			"```sh",
			"echo @ignored_fenced",
			"```",
		].join("\n");
		const server = opsServer({
			online: [onlineSession("s-lead", { name: "Lead", project: "pika-server", recorded: true })],
			members: [makeMember("s-lead", "Lead", "pika-server")],
			messages: [makeRoomMsg("m-mentions", text, { project: "pika-server" })],
		});
		renderApp("/chatrooms/ops", server.fetch);
		const bubble = await waitSel('[data-imessage-bubble="m-mentions"]');
		expect([
			$<HTMLAnchorElement>("a[data-sender]", bubble)?.getAttribute("href"),
			[...bubble.querySelectorAll("[data-message-body] [data-mention]")].map((el) => el.textContent),
		]).toEqual(["/s/s-lead", ["@rhea", "@stackbench"]]);
	});
});

describe("what is unread", () => {
	const message = (room: string, seq: number, more: Partial<RelayRoomMessage> = {}) => ({
		...makeRoomMsg(`${room}-${seq}`, `Message ${seq}`, { seq, room }),
		...more,
	});
	const unread = (name: string) => $(`[data-imessage-thread="room:${name}"]`)?.hasAttribute("data-unread");
	/** The message that stands under the line `New`. */
	const firstNew = () => $("[data-new-line]")?.closest("[data-imessage-bubble]")?.getAttribute("data-imessage-bubble") ?? null;
	const say = (server: Server, name: string, next: RelayRoomMessage) => {
		const entry = server.state.relayRooms.find((item) => item.room.name === name)!;
		entry.messages.push(next);
		Object.assign(entry.room, { lastMessage: next, messageCount: entry.messages.length });
	};
	const poll = () => act(() => vi.advanceTimersByTimeAsync(RELAY_POLL_MS + 100));
	const open = async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = createFakeServer({
			relayRooms: [makeRoom("ops", { messages: [message("ops", 1)] }), makeRoom("beta", { messages: [message("beta", 1)] })],
		});
		await openChat("/chatrooms/ops", server, "#ops");
		await waitSel('[data-imessage-bubble="ops-1"]');
		await waitSel('[data-imessage-thread="room:beta"]');
		return server;
	};
	const goTo = async (name: string) => {
		click(`[data-imessage-thread="room:${name}"]`);
		await waitSel(`[data-imessage-bubble="${name}-1"]`);
	};
	const setPage = (state: "visible" | "hidden") => {
		vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
		act(() => void document.dispatchEvent(new Event("visibilitychange")));
	};
	afterEach(() => {
		vi.restoreAllMocks();
		localStorage.clear();
	});

	it("is nothing at first, then what others post elsewhere, until the room is opened", async () => {
		localStorage.clear();
		const server = await open();
		expect([unread("ops"), unread("beta"), firstNew()]).toEqual([false, false, null]);
		say(server, "beta", message("beta", 2));
		say(server, "ops", message("ops", 2));
		await poll();
		await waitFor(() => expect(unread("beta")).toBe(true));
		// It arrived on the screen.
		expect([unread("ops"), firstNew()]).toEqual([false, null]);

		await goTo("beta");
		await waitFor(() => expect(firstNew()).toBe("beta-2"));
		expect(unread("beta")).toBe(false);
		// The line stays until the room is left.
		say(server, "beta", message("beta", 3));
		await poll();
		await waitSel('[data-imessage-bubble="beta-3"]');
		expect(firstNew()).toBe("beta-2");
		await goTo("ops");
		await goTo("beta");
		await poll();
		expect(firstNew()).toBeNull();
	});

	it("is not what the owner wrote", async () => {
		localStorage.clear();
		const server = await open();
		say(server, "beta", message("beta", 2, { from: { kind: "web" } }));
		await poll();
		expect(unread("beta")).toBe(false);
	});

	it("is what came while the tab was hidden, or the stream was not at its end", async () => {
		localStorage.clear();
		const server = await open();
		await poll();
		setPage("hidden");
		say(server, "ops", message("ops", 2));
		await poll();
		setPage("visible");
		await poll();
		await waitFor(() => expect(firstNew()).toBe("ops-2"));

		await goTo("beta");
		await poll();
		const stream = $("[data-imessage-stream]")!;
		Object.defineProperty(stream, "scrollHeight", { configurable: true, value: 3_000 });
		fireEvent.scroll(stream);
		say(server, "beta", message("beta", 2));
		await poll();
		await waitFor(() => expect(firstNew()).toBe("beta-2"));
		expect(unread("beta")).toBe(true);
		stream.scrollTop = 3_000;
		fireEvent.scroll(stream);
		await waitFor(() => expect(unread("beta")).toBe(false));
	});
});

describe("chatroom handles", () => {
	const at = new Date().toISOString();
	const MILO = "0199aa00-1111-7222-8333-444455556666";
	const NORA = "0199aa00-2222-7222-8333-444455556666";
	const TITLE = "Fix the relay reconnect loop after the laptop wakes from a long sleep";
	const members = [
		{ sessionId: MILO, device: "mini", title: TITLE, project: "pika-server", state: "idle" as const, online: true, joinedAt: at },
		{ sessionId: NORA, device: "mini", name: "Frontend", project: "pika-web", state: "offline" as const, online: false, joinedAt: at },
	];
	const from = { kind: "session" as const, sessionId: MILO, device: "mini", title: TITLE, project: "pika-server" };
	const post = { room: "ops", mentions: [], urgent: false, hops: 1, at };
	const fake = (handles?: Record<string, string>) =>
		createFakeServer({
			handles,
			online: [
				onlineSession(MILO, { name: undefined, title: TITLE, project: "pika-server" }),
				onlineSession("s-free", { name: "Free", project: "notes" }),
			],
			relayEvents: [
				relayEvent("e-1", 60_000, {
					from,
					to: { sessionId: NORA, device: "mini", name: "Frontend", project: "pika-web" },
					text: "Is the client ready?",
				}),
			],
			relayRooms: [
				{
					room: { name: "ops", createdAt: at, updatedAt: at, messageCount: 2, members, representative: MILO },
					messages: [
						{ ...post, id: "m-1", seq: 1, from, text: "@Nora the server side is in.", notified: [{ sessionId: NORA, name: "Frontend" }] },
						{ ...post, id: "m-2", seq: 2, from: { kind: "web" }, text: "Thanks.", notified: [], replyTo: "m-1" },
					],
				},
			],
			swarmBoards: [
				{
					sessionId: MILO,
					device: "mini",
					deviceName: "mini",
					title: TITLE,
					project: "pika-server",
					updatedAt: at,
					receivedAt: at,
					cards: [],
				},
			],
		});
	const open = async (path: string, server: ReturnType<typeof fake>, title: string) => {
		renderApp(path, server.fetch);
		return waitFor(() => {
			const node = document.querySelector<HTMLElement>("[data-imessage]")!;
			expect(node?.querySelector("[data-imessage-active-title]")?.textContent).toBe(title);
			expect(node.querySelector("[data-imessage-bubble]")).toBeTruthy();
			return node;
		}, firstRender);
	};
	const text = (root: ParentNode, selector: string) => root.querySelector(selector)?.textContent;

	it("names room members by handle, with the title beside it where there is room", async () => {
		const messenger = await open("/chatrooms/ops", fake({ [MILO]: "Milo", [NORA]: "Nora" }), "#ops");
		const first = messenger.querySelector<HTMLElement>('[data-imessage-bubble="m-1"]')!;
		const sender = first.querySelector<HTMLElement>("[data-sender]")!;
		expect(sender.textContent).toBe("Milo");
		expect(sender.classList.contains("mono")).toBe(false);
		// Its title, project and machine stand in the rail and in the details.
		expect(first.textContent).not.toContain(TITLE);
		expect(first.textContent).not.toContain("pika-server");
		expect(text(first, "[data-notified]")).toBe("Notified Nora");
		expect(text(messenger, '[data-imessage-reply-context="m-1"]')).toContain("Milo");
		expect(text(messenger, '[data-imessage-reply-context="m-1"]')).not.toContain(TITLE);
		expect(text(messenger, "[data-imessage-manage-members]")).toContain("3");
		fireEvent.click(messenger.querySelector<HTMLButtonElement>("[data-imessage-notify-trigger]")!);
		expect([...document.querySelectorAll("[data-imessage-notify-chip]")].map((node) => node.textContent)).toEqual([
			"All@all",
			"MiloRep",
			"Nora",
		]);

		fireEvent.click(first.querySelector<HTMLButtonElement>("[data-imessage-reply]")!);
		expect(text(messenger, "[data-imessage-reply-banner]")).toContain("Replying toMilo");

		fireEvent.click(messenger.querySelector<HTMLButtonElement>("[data-imessage-manage-members]")!);
		const lines = [...messenger.querySelectorAll("[data-imessage-room-members] li")].map((row) => row.textContent);
		expect(lines).toEqual([`MiloRepIdle${TITLE}`, "NoraOfflineFrontend"]);

		const header = messenger.querySelector<HTMLElement>("[data-imessage-header]")!;
		expect(within(header).queryByRole("group", { name: "Room view" })).toBeNull();
		expect(within(header).queryByRole("button", { name: "Board" })).toBeNull();
		expect(messenger.querySelector("[data-room-board]")).toBeNull();
		expect(messenger.querySelector("[data-imessage-input]")).toBeTruthy();
	});

	it("names sessions by handle in direct messages and the new room dialog, and finds them by it", async () => {
		const messenger = await open(`/chatrooms?dm=${MILO}`, fake({ [MILO]: "Milo", [NORA]: "Nora" }), "Milo");
		const row = (id: string) => messenger.querySelector<HTMLElement>(`[data-imessage-thread="dm:${id}"]`);
		expect(text(messenger, "[data-imessage-header]")).toContain(TITLE);
		expect(row(MILO)?.textContent).toMatch(/^Milo/);
		expect(row(MILO)?.title).toContain(TITLE);
		expect(row(MILO)?.title).toContain("Milo: Is the client ready?");
		expect(row(NORA)?.textContent).toMatch(/^Nora/);
		expect(row(NORA)?.title).toContain("Frontend");
		// Zero-message online session stays hidden at rest and appears on search.
		expect(row("s-free")).toBeNull();
		expect(messenger.querySelector<HTMLTextAreaElement>("[data-imessage-input]")!.placeholder).toBe("Message Milo");
		expect(text(messenger, '[data-imessage-bubble="e-1"]')).toMatch(/Milo\d\d:\d\dIs the client ready\?/);

		click("[data-imessage-search-toggle]", messenger);
		const search = await waitSel<HTMLInputElement>("[data-imessage-search]", messenger);
		fireEvent.change(search, { target: { value: "free" } });
		expect(row("s-free")?.textContent).toMatch(/^Free/);
		for (const query of ["milo", "@Milo", "reconnect loop"]) {
			fireEvent.change(search, { target: { value: query } });
			expect(row(MILO)).toBeTruthy();
			expect(row(NORA)).toBeNull();
			expect(messenger.querySelector('[data-imessage-thread="room:ops"]')).toBeTruthy();
		}

		fireEvent.click(messenger.querySelector<HTMLButtonElement>("[data-imessage-new-room]")!);
		const dialog = screen.getByRole("dialog", { name: "New room" });
		fireEvent.change(within(dialog).getByLabelText("Filter agents for room"), { target: { value: "milo" } });
		expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1);
		expect(within(dialog).getByRole("checkbox", { name: new RegExp(`^Milo ${TITLE}`) })).toBeTruthy();
	});

	it("keeps an offline session's handle from its room when a link opens its direct messages", async () => {
		const server = fake({ [NORA]: "Nora" });
		server.state.relayEvents.length = 0;
		renderApp(`/chatrooms?dm=${NORA}`, server.fetch);
		await waitFor(() => expect(text(document, "[data-imessage-active-title]")).toBe("Nora"), firstRender);
	});

	it("wakes a member by the handle in the text, and says which members an ambiguous id could be", async () => {
		const server = fake({ [MILO]: "Milo", [NORA]: "Nora" });
		const messenger = await open("/chatrooms/ops", server, "#ops");
		const send = (value: string) => {
			fireEvent.change(messenger.querySelector<HTMLTextAreaElement>("[data-imessage-input]")!, { target: { value } });
			fireEvent.click(messenger.querySelector<HTMLButtonElement>("[data-imessage-send]")!);
		};
		send("请@nora, look.");
		await waitFor(() => expect([...messenger.querySelectorAll("[data-notified]")].map((node) => node.textContent)).toHaveLength(2));
		expect(text(messenger, "[data-imessage-feedback]")).toBeUndefined();
		send("@0199aa00 and @Bob, look.");
		await waitFor(() => expect(text(messenger, "[data-imessage-feedback]")).toBe("Not members: @Bob. @0199aa00 could be Milo, Nora"));
	});

	it("shows sessions by title, else id, and mentions them by id, when the server sends no handle", async () => {
		const messenger = await open("/chatrooms/ops", fake(), "#ops");
		const first = messenger.querySelector<HTMLElement>('[data-imessage-bubble="m-1"]')!;
		expect(text(first, "[data-sender]")).toBe(TITLE);
		expect(within(first).getAllByText(TITLE)).toHaveLength(1);
		expect(text(first, "[data-notified]")).toBe("Notified Frontend");
		expect(text(messenger, `[data-imessage-thread="dm:${NORA}"]`)).toMatch(/^Frontend/);

		fireEvent.click(messenger.querySelector<HTMLButtonElement>("[data-imessage-manage-members]")!);
		const lines = [...messenger.querySelectorAll("[data-imessage-room-members] li")].map((row) => row.textContent);
		expect(lines).toEqual([`${TITLE}RepIdle`, "FrontendOffline"]);

		const input = messenger.querySelector<HTMLTextAreaElement>("[data-imessage-input]")!;
		fireEvent.change(input, { target: { value: "@front" } });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(input.value).toBe(`@${NORA} `);
	});
});
