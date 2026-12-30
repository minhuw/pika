import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LAYOUT_GUARD_MS } from "../src/lib/hooks";
import { HEALTH_RETRY_MS, RELAY_BADGE_POLL_MS, RELAY_POLL_MS } from "../src/lib/relay";
import { onlineSession, relayEvent, summary } from "./support/fixtures";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { createDeferred } from "./support/workspace";

const SESSIONS = "/api/v1/relay/sessions";
const EVENTS = "/api/v1/relay/events";
const BARE_ID = "cccc3333-0000-4000-8000-000000000001";

type Server = ReturnType<typeof createFakeServer>;
const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const $$ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];
const byAttr = (attr: string, id: string) => {
	const node = $(`[${attr}="${id}"]`);
	if (!node) throw new Error(`no ${attr}=${id}`);
	return node;
};
const row = (id: string) => byAttr("data-online-session", id);
const event = (id: string) => byAttr("data-relay-event", id);
const rowIds = () => $$("[data-online-session]").map((n) => n.dataset.onlineSession ?? "");
const eventIds = () => $$("[data-relay-event]").map((n) => n.dataset.relayEvent ?? "");
const count = (s: { calls: string[] }, path: string) => s.calls.filter((c) => c === path).length;
const relayCalls = (s: { calls: string[] }) => s.calls.filter((c) => c.startsWith("/api/v1/relay/"));
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const nav = () => screen.findByRole("navigation", { name: "Main" }, firstRender);
const btn = (name: string | RegExp, root?: HTMLElement) =>
	(root ? within(root) : screen).getByRole("button", { name }) as HTMLButtonElement;
const expectTexts = (root: HTMLElement, texts: string[]) => {
	for (const t of texts) expect(within(root).getByText(t)).toBeTruthy();
};
const mount = (path: string, opts: Parameters<typeof createFakeServer>[0] = {}, state?: Partial<Server["state"]>) => {
	const server = createFakeServer(opts);
	if (state) Object.assign(server.state, state);
	const view = renderApp(path, server.fetch);
	return { server, view };
};
const mountActive = (opts: Parameters<typeof createFakeServer>[0] = {}) => mount("/active", opts).server;
const setHidden = (hidden: boolean) => {
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
	document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
};
async function advanceUntil(done: () => boolean, limitMs = RELAY_POLL_MS * 2) {
	for (let elapsed = 0; elapsed < limitMs; elapsed += 100) {
		if (done()) return;
		await advance(100);
	}
	throw new Error("timed out");
}
async function openComposer(label: string) {
	const opener = await screen.findByRole("button", { name: `Message ${label}` }, firstRender);
	opener.focus();
	fireEvent.click(opener);
	const dialog = screen.getByRole("dialog", { name: `Message ${label}` });
	return { dialog, text: within(dialog).getByLabelText("Message text") as HTMLTextAreaElement };
}
async function openAlpha(state?: Partial<Server["state"]>, wrapFetch?: (s: Server) => typeof fetch) {
	const server = createFakeServer({ online: [onlineSession("s-a", { name: "Alpha" })] });
	if (state) Object.assign(server.state, state);
	renderApp("/active", wrapFetch ? wrapFetch(server) : server.fetch);
	return { server, ...(await openComposer("Alpha")) };
}
function sendMsg(dialog: HTMLElement, text: HTMLTextAreaElement, value: string, via: "click" | "ctrl" | "meta" = "click") {
	fireEvent.change(text, { target: { value } });
	if (via === "click") fireEvent.click(btn("Send", dialog));
	else fireEvent.keyDown(text, { key: "Enter", ...(via === "ctrl" ? { ctrlKey: true } : { metaKey: true }) });
}
async function expectStoppedPolling(server: Server) {
	const before = relayCalls(server).length;
	await advance(RELAY_POLL_MS * 3);
	expect(relayCalls(server).length).toBe(before);
}

afterEach(() => {
	vi.useRealTimers();
	if (Object.hasOwn(document, "visibilityState")) {
		delete (document as { visibilityState?: unknown }).visibilityState;
		document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
	}
});

describe("active sessions page", () => {
	it("groups online sessions by device, oldest connection first", async () => {
		mountActive({
			online: [
				onlineSession("aaaa1111-0000", { name: "Refactor the parser", state: "busy", onlineMs: 125 * 60_000, model: "codex/gpt-5@200k" }),
				onlineSession("bbbb2222-0000", {
					name: undefined,
					title: "Fix the flaky test",
					onlineMs: 10 * 60_000,
					recorded: false,
					stateMs: 30_000,
				}),
				onlineSession(BARE_ID, {
					device: "laptop",
					host: "laptop.local",
					name: undefined,
					title: undefined,
					model: undefined,
					project: "dotfiles",
					cwd: "/Users/me/dotfiles",
					onlineMs: 30_000,
				}),
			],
		});
		expect(await screen.findByRole("heading", { name: "Active sessions", level: 1 }, firstRender)).toBeTruthy();
		await waitFor(() => expect(rowIds()).toHaveLength(3));
		expect([$$("[data-relay-device]").map((g) => g.dataset.relayDevice), rowIds()]).toEqual([
			["laptop", "mini"],
			[BARE_ID, "aaaa1111-0000", "bbbb2222-0000"],
		]);
		expectTexts(screen.getByRole("region", { name: "Sessions on mini" }), ["2 sessions", "mini.lan"]);

		const busy = row("aaaa1111-0000");
		expect([
			within(busy).getByRole("link", { name: "Refactor the parser" }).getAttribute("href"),
			$("[data-session-state]", busy)?.getAttribute("data-session-state"),
			within(busy).queryByText("codex/gpt-5@200k"),
		]).toEqual(["/s/aaaa1111-0000", "busy", null]);
		expectTexts(busy, ["Busy", "gpt-5", "pika", "/home/me/code/pika", "Online 2h 5m", "Last activity 3 minutes ago"]);

		const unrecorded = row("bbbb2222-0000");
		expectTexts(unrecorded, ["Fix the flaky test", "Idle", "Online 10m", "Last activity just now"]);
		expect(within(unrecorded).queryByRole("link")).toBeNull();

		const bare = row(BARE_ID);
		expect([
			Boolean(within(bare).getByRole("link", { name: "cccc3333" })),
			$("[data-model]", bare),
			Boolean(btn("Message cccc3333", bare)),
		]).toEqual([true, null, true]);
		expectTexts(bare, ["dotfiles", "Online <1m"]);
		expect(rowIds().map((id) => row(id).getAttribute("aria-label"))).toEqual([null, null, null]);
	});

	it("explains how sessions appear when none are online", async () => {
		mountActive();
		const text = (await screen.findByText("No sessions online")).parentElement?.textContent ?? "";
		for (const part of ["pi sessions connected to pika appear here while they run", "relay", "pika-node join"])
			expect(text).toContain(part);
		expect(
			await screen.findByText(
				"No messages yet. Messages between sessions, and the ones you send from here, show up here; pika keeps the last 500.",
			),
		).toBeTruthy();
	});

	it("polls sessions and messages every 3 seconds, and pauses while the tab is hidden", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = mountActive({ online: [onlineSession("s-a")] });
		const counts = () => [count(server, SESSIONS), count(server, EVENTS)];
		await waitFor(() => expect([rowIds(), counts()]).toEqual([["s-a"], [1, 1]]));

		server.state.online.push(onlineSession("s-b", { device: "laptop" }));
		server.state.relayEvents.unshift(relayEvent("m1"));
		await advance(RELAY_POLL_MS);
		await waitFor(() => expect([rowIds(), eventIds(), counts()]).toEqual([["s-b", "s-a"], ["m1"], [2, 2]]));

		setHidden(true);
		await advance(RELAY_POLL_MS * 3);
		expect(counts()).toEqual([2, 2]);
		setHidden(false);
		await advance(RELAY_POLL_MS);
		await waitFor(() => expect(counts()).toEqual([3, 3]));
		await advance(RELAY_BADGE_POLL_MS);
		expect(count(server, SESSIONS)).toBe(3 + RELAY_BADGE_POLL_MS / RELAY_POLL_MS);
	});

	it("disables Message for a moment after sessions come or go", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = mountActive({ online: [onlineSession("s-a", { name: "Alpha" })] });
		expect(((await screen.findByRole("button", { name: "Message Alpha" })) as HTMLButtonElement).disabled).toBe(false);

		server.state.online.push(onlineSession("s-b", { name: "Beta", onlineMs: 1_000 }));
		await advanceUntil(() => screen.queryByRole("button", { name: "Message Beta" }) !== null);
		expect([btn("Message Alpha").disabled, btn("Message Beta").disabled]).toEqual([true, true]);
		fireEvent.click(btn("Message Beta"));
		expect(screen.queryByRole("dialog")).toBeNull();
		await advance(LAYOUT_GUARD_MS);
		expect(btn("Message Beta").disabled).toBe(false);

		server.state.online = server.state.online.filter((item) => item.id !== "s-a");
		await advanceUntil(() => screen.queryByRole("button", { name: "Message Alpha" }) === null);
		expect(btn("Message Beta").disabled).toBe(true);
		await advance(LAYOUT_GUARD_MS);
		expect(btn("Message Beta").disabled).toBe(false);
	});
});

describe("device names", () => {
	const MAC_A = "4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a";
	const MAC_B = "0a9b8c7d-1111-4222-8333-444455556666";

	it("groups sessions by device id, headed and sorted by the device's name", async () => {
		mountActive({
			online: [
				onlineSession("s-1", { device: MAC_A, deviceName: "MacBook", host: "macbook-a.local", onlineMs: 60_000 }),
				onlineSession("s-2", { device: MAC_B, deviceName: "MacBook", host: "macbook-b.local", onlineMs: 50_000 }),
				onlineSession("s-3", { device: "zz-legacy", deviceName: "alpha box", onlineMs: 40_000 }),
				onlineSession("s-4", { device: "old-server", deviceName: undefined, host: "old-server", onlineMs: 30_000 }),
				onlineSession("s-5", { device: MAC_A, deviceName: "MacBook", host: "macbook-a.local", onlineMs: 20_000 }),
			],
		});
		await waitFor(() => expect(rowIds()).toHaveLength(5));
		const groups = $$("[data-relay-device]");
		expect(groups.map((g) => [g.dataset.relayDevice, g.dataset.deviceName])).toEqual([
			["zz-legacy", "alpha box"],
			[MAC_B, "MacBook"],
			[MAC_A, "MacBook"],
			["old-server", "old-server"],
		]);
		expect([
			groups[0].getAttribute("aria-label"),
			Boolean(within(groups[0]).getByText("alpha box")),
			within(groups[0]).queryByText("zz-legacy"),
		]).toEqual(["Sessions on alpha box", true, null]);
		expectTexts(groups[2], ["2 sessions", "macbook-a.local"]);
		expect([rowIds(), within(groups[3]).getAllByText("old-server").length]).toEqual([["s-3", "s-2", "s-1", "s-5", "s-4"], 1]);
	});

	it("names devices in messages, falling back to their ids", async () => {
		mountActive({
			relayEvents: [
				relayEvent("m1", 60_000, {
					from: { kind: "session", sessionId: "s-a", device: MAC_A, deviceName: "Studio Mac", name: "Planner" },
					to: { sessionId: "s-b", device: "laptop", name: "Reviewer" },
				}),
			],
		});
		await waitFor(() => expect(eventIds()).toEqual(["m1"]));
		expectTexts(event("m1"), ["Planner on Studio Mac", "Reviewer on laptop"]);
	});

	it("names the device in the composer and its result", async () => {
		mountActive({ online: [onlineSession("s-a", { name: "Alpha", device: MAC_A, deviceName: "Studio Mac" })] });
		const { dialog, text } = await openComposer("Alpha");
		expect([dialog.textContent?.includes("Studio Mac"), dialog.textContent?.includes(MAC_A)]).toEqual([true, false]);
		sendMsg(dialog, text, "hi");
		expect(await within(dialog).findByText("Delivered to Alpha on Studio Mac.")).toBeTruthy();
	});
});

describe("message composer", () => {
	it("sends with Ctrl+Enter and shows that the message was delivered", async () => {
		const { server, dialog, text } = await openAlpha();
		const send = btn("Send", dialog);
		expect(send.disabled).toBe(true);
		await waitFor(() => expect(document.activeElement).toBe(text));
		fireEvent.change(text, { target: { value: "Please rebase onto main." } });
		expect(send.disabled).toBe(false);
		fireEvent.keyDown(text, { key: "Enter", ctrlKey: true });

		const result = await within(dialog).findByText("Delivered to Alpha on mini.");
		expect([
			result.closest("[data-send-result]")?.getAttribute("data-send-result"),
			Boolean(result.closest("[role=status]")),
			text.value,
		]).toEqual(["delivered", true, ""]);
		expect(server.mutations).toEqual([
			{
				method: "POST",
				path: "/api/v1/relay/messages",
				body: { id: expect.stringMatching(/^msg_/), to: "s-a", text: "Please rebase onto main.", urgent: false },
				json: true,
			},
		]);
		expectTexts(await waitFor(() => event("web-1")), ["You (web)", "Alpha on mini", "delivered"]);
	});

	it("sends with Cmd+Enter, marks urgent, and reports a queued message", async () => {
		const { server, dialog, text } = await openAlpha({ relayAck: false });
		fireEvent.click(within(dialog).getByRole("checkbox", { name: /Urgent/ }));
		sendMsg(dialog, text, "Stop and check the logs.", "meta");
		expect((await within(dialog).findByText(/^Queued for Alpha on mini: it has not been delivered yet\./)).textContent).toContain(
			"within 5 minutes it is dropped",
		);
		expect([
			server.mutations.map((m) => m.body),
			within(dialog)
				.getByRole("checkbox", { name: /Urgent/ })
				.getAttribute("aria-checked") === "true",
		]).toEqual([[{ id: expect.stringMatching(/^msg_/), to: "s-a", text: "Stop and check the logs.", urgent: true }], false]);
		expectTexts(await waitFor(() => event("web-1")), ["queued", "urgent"]);
	});

	it.each([
		[
			"shows a rate_limited refusal as a readable reason and keeps the text",
			{ relayFailure: "rate_limited" },
			"Too many messages in the last minute. Wait a moment and try again.",
			true,
			null,
			null,
		],
		[
			"shows a mailbox_full refusal as a readable reason and keeps the text",
			{ relayFailure: "mailbox_full" },
			"Too many messages are waiting to be delivered. Try again later.",
			true,
			null,
			null,
		],
		[
			"shows a unknown_session refusal as a readable reason and keeps the text",
			{ relayFailure: "unknown_session" },
			"pika doesn't know this session: it is offline and was never uploaded.",
			true,
			null,
			null,
		],
		[
			"shows a too_large refusal as a readable reason and keeps the text",
			{ relayFailure: "too_large" },
			"The message is too long: the limit is 32 KiB.",
			true,
			null,
			null,
		],
		[
			"shows a invalid refusal as a readable reason and keeps the text",
			{ relayFailure: "invalid" },
			"The message is empty, or the target, replyTo, or mention is not valid.",
			true,
			null,
			null,
		],
		[
			"reads mailbox_full from a 429 as a full mailbox",
			{ relayFailure: "mailbox_full" },
			"Too many messages are waiting to be delivered. Try again later.",
			false,
			429,
			"rejected: mailbox full",
		],
		["says relay is off when a send gets relay_disabled", null, "Relay is turned off on this server.", false, null, null],
	])("%s", async (_, state, message, checkKeepText, expectedStatus, eventLabel) => {
		const statuses: number[] = [];
		const wrap = expectedStatus
			? (s: Server) =>
					(async (i, init) => {
						const r = await s.fetch(i, init);
						if (String(i).includes("relay/messages")) statuses.push(r.status);
						return r;
					}) as typeof fetch
			: undefined;
		const { server, dialog, text } = await openAlpha(state ?? undefined, wrap);
		if (!state) server.state.relay = false;
		sendMsg(dialog, text, "Hello");
		const alert = await within(dialog).findByRole("alert");
		expect(alert.textContent).toContain(message);
		if (checkKeepText)
			expect([alert.textContent?.includes("Not sent"), text.value, (await waitFor(() => event("web-1"))).dataset.status]).toEqual([
				true,
				"Hello",
				"rejected",
			]);
		if (expectedStatus) expect(statuses).toEqual([expectedStatus]);
		if (eventLabel) expect(within(await waitFor(() => event("web-1"))).getByText(eventLabel)).toBeTruthy();
	});

	it("refuses text over 32 KiB before sending", async () => {
		const { server, dialog, text } = await openAlpha();
		fireEvent.change(text, { target: { value: "é".repeat(16 * 1024 + 1) } });
		expect([Boolean(within(dialog).getByText("The message is too long: the limit is 32 KiB.")), btn("Send", dialog).disabled]).toEqual([
			true,
			true,
		]);
		fireEvent.keyDown(text, { key: "Enter", ctrlKey: true });
		expect(server.mutations).toEqual([]);
	});

	it("closes on Escape only while empty and returns focus to its button; plain Enter adds a line", async () => {
		const { server, dialog, text } = await openAlpha();
		fireEvent.change(text, { target: { value: "Hello" } });
		fireEvent.keyDown(text, { key: "Enter" });
		expect(server.mutations).toEqual([]);
		fireEvent.keyDown(text, { key: "Escape" });
		expect([Boolean(screen.getByRole("dialog")), text.value]).toEqual([true, "Hello"]);
		fireEvent.click(dialog.parentElement!);
		expect(screen.getByRole("dialog")).toBeTruthy();
		fireEvent.change(text, { target: { value: "" } });
		fireEvent.keyDown(text, { key: "Escape", isComposing: true });
		expect(screen.getByRole("dialog")).toBeTruthy();
		fireEvent.keyDown(text, { key: "Escape" });
		expect([screen.queryByRole("dialog"), document.activeElement]).toEqual([null, btn("Message Alpha")]);
	});

	it("keeps the previous result, below the buttons, while the next message is sending", async () => {
		const { server, dialog, text } = await openAlpha();
		sendMsg(dialog, text, "First", "ctrl");
		await within(dialog).findByText("Delivered to Alpha on mini.");
		const result = () => $("[data-send-result]", dialog);
		const close = btn("Close", dialog);
		expect(close.compareDocumentPosition(result()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		const hold = createDeferred();
		Object.assign(server.state, { relayHold: hold.promise, relayAck: false });
		sendMsg(dialog, text, "Second");
		expect(await within(dialog).findByRole("button", { name: "Sending…" })).toBeTruthy();
		expect([result()?.dataset.sendResult, result()?.getAttribute("aria-busy")]).toEqual(["delivered", "true"]);

		hold.resolve();
		await waitFor(() => expect(result()?.dataset.sendResult).toBe("queued"));
		expect(result()?.hasAttribute("aria-busy")).toBe(false);
		fireEvent.change(text, { target: { value: "x".repeat(32 * 1024 + 1) } });
		expect(
			close.compareDocumentPosition(within(dialog).getByText("The message is too long: the limit is 32 KiB.")) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("sends once when Ctrl+Enter is pressed twice before it re-renders", async () => {
		const { server, dialog, text } = await openAlpha();
		fireEvent.change(text, { target: { value: "Only once" } });
		act(() => {
			fireEvent.keyDown(text, { key: "Enter", ctrlKey: true });
			fireEvent.keyDown(text, { key: "Enter", ctrlKey: true });
		});
		await within(dialog).findByText("Delivered to Alpha on mini.");
		expect(server.mutations).toHaveLength(1);
	});
});

describe("recent messages", () => {
	it("lists messages newest first with sender, target, status, and time", async () => {
		mountActive({
			relayEvents: [
				relayEvent("m4", 5_000, { status: "queued", urgent: true }),
				relayEvent("m3", 60_000, {
					from: { kind: "web" },
					to: { sessionId: "deadbeef-1234-4abc-8def-0123456789ab" },
					status: "rejected",
					reason: "unknown_session",
				}),
				relayEvent("m2", 120_000, { status: "expired", replyTo: "m1" }),
				relayEvent("m1", 3_600_000, {
					from: { kind: "session", sessionId: "s-c", device: "studio", title: "Write docs" },
					status: "rejected",
					reason: "rate_limited",
				}),
			],
		});
		await waitFor(() => expect(eventIds()).toEqual(["m4", "m3", "m2", "m1"]));
		expectTexts(event("m4"), ["Planner on mini", "Reviewer on laptop", "queued", "urgent", "just now", "Message m4"]);
		expectTexts(event("m3"), ["You (web)", "deadbeef", "rejected: unknown session", "1 minute ago"]);
		expect($("[data-target]", event("m3"))?.getAttribute("title")).toBe("deadbeef-1234-4abc-8def-0123456789ab");
		expectTexts(event("m2"), ["expired", "reply"]);
		expectTexts(event("m1"), ["Write docs on studio", "rejected: rate limited", "1 hour ago"]);
	});

	it("cuts only UUIDs short and shows other ids in full, ending long ones in an ellipsis", async () => {
		mountActive({
			relayEvents: [
				relayEvent("m2", 60_000, { to: { sessionId: "no-such-session" } }),
				relayEvent("m1", 120_000, {
					from: { kind: "session", sessionId: "0199aa00-1111-7222-8333-444455556666", device: "mini" },
					to: { sessionId: "a".repeat(120) },
				}),
			],
		});
		await waitFor(() => expect(eventIds()).toEqual(["m2", "m1"]));
		const [target, long, named] = [
			$("[data-target]", event("m2"))!,
			$("[data-target]", event("m1"))!,
			$("[data-sender] span:last-child", event("m2"))!,
		];
		expect([
			target.textContent,
			target.classList.contains("truncate"),
			within(event("m1")).getByText("0199aa00 on mini").classList.contains("truncate"),
		]).toEqual(["no-such-session", true, true]);
		expect([long.textContent, long.classList.contains("truncate"), named.textContent, named.classList.contains("break-words")]).toEqual([
			"a".repeat(120),
			true,
			"Planner on mini",
			true,
		]);
	});

	it("collapses long text to three lines and expands it, keeping that across polls", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const long = ["First line", "Second line", "Third line", "Fourth line", "Fifth line"].join("\n");
		const server = mountActive({ relayEvents: [relayEvent("long", 60_000, { text: long }), relayEvent("short", 120_000)] });
		await waitFor(() => expect(eventIds()).toEqual(["long", "short"]));

		expect(within(event("short")).queryByRole("button")).toBeNull();
		const text = () => $("[data-event-text]", event("long"))!;
		const clamped = () => text().classList.contains("line-clamp-3");
		const toggle = btn("Show more", event("long"));
		expect([text().textContent, clamped(), toggle.getAttribute("aria-expanded"), toggle.getAttribute("aria-controls")]).toEqual([
			long,
			true,
			"false",
			text().id,
		]);

		fireEvent.click(toggle);
		expect([clamped(), btn("Show less", event("long")).getAttribute("aria-expanded")]).toEqual([false, "true"]);
		server.state.relayEvents = [
			{ ...server.state.relayEvents[0], status: "queued" },
			{ ...server.state.relayEvents[1], status: "expired" },
		];
		await advance(RELAY_POLL_MS);
		await waitFor(() => expect(event("long").dataset.status).toBe("queued"));
		expect(clamped()).toBe(false);
		fireEvent.click(btn("Show less", event("long")));
		expect(clamped()).toBe(true);
	});

	it("collapses a single long paragraph too", async () => {
		mountActive({ relayEvents: [relayEvent("para", 60_000, { text: "word ".repeat(100) })] });
		expect(await within(await waitFor(() => event("para"))).findByRole("button", { name: "Show more" })).toBeTruthy();
	});
});

describe("active sessions in the band", () => {
	async function moreItems(main: HTMLElement): Promise<string[]> {
		fireEvent.click(btn("More", main));
		const items = (await screen.findAllByRole("menuitem")).map((el) => el.textContent ?? "");
		fireEvent.keyDown(screen.getAllByRole("menuitem")[0]!, { key: "Escape" });
		return items;
	}
	async function expectBandRelay(main: HTMLElement, shown: boolean) {
		const link = within(main).queryByRole("link", { name: /Active sessions/ });
		const items = await moreItems(main);
		expect([Boolean(link), items.includes("Chatrooms")]).toEqual([shown, shown]);
		return { link, items };
	}

	it("sits in the primary tabs with a count of online sessions, refreshed on other pages", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const { server } = mount("/", { online: [onlineSession("s-a"), onlineSession("s-b", { device: "laptop" })] });
		const main = await nav();
		const item = await within(main).findByRole("link", { name: /^Active sessions/ });
		await waitFor(() => expect($("[data-online-count]", item)?.textContent).toBe("2 online"));
		expect(
			within(main)
				.getAllByRole("link")
				.map((l) => l.getAttribute("href")),
		).toEqual(["/", "/runs", "/active", "/statistics", "/search"]);

		server.state.online.push(onlineSession("s-c"));
		await advance(RELAY_BADGE_POLL_MS);
		await waitFor(() => expect([$("[data-online-count]", item)?.textContent, count(server, SESSIONS)]).toEqual(["3 online", 2]));

		fireEvent.click(item);
		expect(await screen.findByRole("heading", { name: "Active sessions", level: 1 }, firstRender)).toBeTruthy();
		await waitFor(() => expect(rowIds()).toHaveLength(3));
		server.state.online = [];
		await advance(RELAY_POLL_MS);
		await waitFor(() => expect($("[data-online-count]", item)).toBeNull());
		expect(screen.getByText("No sessions online")).toBeTruthy();
	});

	it("retries a failed health request, then keeps asking slowly until the item can show", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const first = mount("/", { online: [onlineSession("s-a")] }, { healthFailures: 1 }).view;
		await advance(1_000);
		await waitFor(() =>
			expect(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /^Active sessions/ })).toBeTruthy(),
		);
		first.unmount();

		const { server: down } = mount("/", { online: [onlineSession("s-a")] }, { healthFailures: 3 });
		const main = await nav();
		await advance(3_000);
		await waitFor(() => expect(count(down, "/api/health")).toBe(3));
		await expectBandRelay(main, false);

		await advance(HEALTH_RETRY_MS);
		const item = await within(main).findByRole("link", { name: /^Active sessions/ });
		expect(await moreItems(main)).toContain("Chatrooms");
		await waitFor(() => expect($("[data-online-count]", item)?.textContent).toBe("1 online"));
		const asked = count(down, "/api/health");
		await advance(HEALTH_RETRY_MS * 2);
		expect(count(down, "/api/health")).toBe(asked);
	});

	it("stops polling relay once signing out starts", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = mountActive({ password: "secret", authenticated: true, online: [onlineSession("s-a")] });
		await waitFor(() => expect(rowIds()).toEqual(["s-a"]));
		fireEvent.click(btn(/Sign out/, await screen.findByRole("banner")));
		expect(await screen.findByLabelText(/password/i)).toBeTruthy();
		await expectStoppedPolling(server);
	});

	it("hides the item and explains on the page when the server runs with PIKA_RELAY=off", async () => {
		const server = mountActive({ features: [] });
		expect((await screen.findByText("Relay is turned off on this server")).closest("[data-callout]")?.textContent).toContain(
			"PIKA_RELAY=off",
		);
		const { items } = await expectBandRelay(await nav(), false);
		expect([items.includes("Nodes"), items.includes("Settings")]).toEqual([false, true]);
		expect(relayCalls(server)).toEqual([]);
	});

	it("hides the item and stops polling once relay routes answer relay_disabled", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const server = mountActive({ online: [onlineSession("s-a")] });
		await waitFor(() => expect(rowIds()).toEqual(["s-a"]));
		await expectBandRelay(await nav(), true);
		server.state.relay = false;
		await advance(RELAY_POLL_MS);
		expect(await screen.findByText("Relay is turned off on this server")).toBeTruthy();
		await expectBandRelay(await nav(), false);
		expect($("[data-online-session]")).toBeNull();
		await expectStoppedPolling(server);
	});
});

describe("session page", () => {
	const openRecorded = async (extra: Parameters<typeof createFakeServer>[0]) => {
		const { server } = mount("/s/s-a", {
			sessions: [{ detail: summary("s-a", { title: "Refactor the parser" }), turns: [], entries: [] }],
			...extra,
		});
		expect(await screen.findByRole("heading", { name: "Refactor the parser", level: 1 }, firstRender)).toBeTruthy();
		return server;
	};

	it("shows an Online badge and a Message action while the session is online", async () => {
		const server = await openRecorded({ online: [onlineSession("s-a", { name: "parser" })] });
		await waitFor(() => expect($("[data-online]")?.textContent).toBe("Online"));
		fireEvent.click(btn("Message this session"));
		const dialog = screen.getByRole("dialog", { name: "Message parser" });
		sendMsg(dialog, within(dialog).getByLabelText("Message text") as HTMLTextAreaElement, "How is it going?", "ctrl");
		expect(await within(dialog).findByText("Delivered to parser on mini.")).toBeTruthy();
		expect(server.mutations.map((m) => m.body)).toEqual([
			{ id: expect.stringMatching(/^msg_/), to: "s-a", text: "How is it going?", urgent: false },
		]);
	});

	it.each([
		["shows neither when the session is offline", { online: [onlineSession("s-other")] }, false],
		["shows neither when relay is off", { features: [] as string[], online: [onlineSession("s-a")] }, true],
	])("%s", async (_, extra, relayOff) => {
		const server = await openRecorded(extra);
		await waitFor(() => expect(relayOff ? server.calls.includes("/api/health") : count(server, SESSIONS) === 1).toBe(true));
		expect([$("[data-online]"), screen.queryByRole("button", { name: "Message this session" })]).toEqual([null, null]);
		if (relayOff) expect(relayCalls(server)).toEqual([]);
	});
});

describe("links into chatrooms", () => {
	it("keeps /active focused on online sessions and events and links into /chatrooms", async () => {
		const at = new Date().toISOString();
		mountActive({
			online: [onlineSession("s-a", { name: "Alpha" })],
			relayRooms: [{ room: { name: "auth-sync", createdAt: at, updatedAt: at, messageCount: 0, members: [] }, messages: [] }],
			relayEvents: [
				relayEvent("m-room", 5_000, {
					from: { kind: "web" },
					to: { sessionId: "#auth-sync", name: "#auth-sync" },
					room: "auth-sync",
					text: "Syncing schema.",
				}),
			],
		});
		await waitFor(() => expect(rowIds()).toEqual(["s-a"]));
		expect([$("[data-imessage]"), within(event("m-room")).getByRole("link", { name: "#auth-sync" }).getAttribute("href")]).toEqual([
			null,
			"/chatrooms/auth-sync",
		]);
		const dmLink = within((await openComposer("Alpha")).dialog).getByRole("link", { name: "Open in Chatrooms" });
		expect(dmLink.getAttribute("href")).toBe("/chatrooms?dm=s-a");
		fireEvent.click(dmLink);
		expect(await screen.findByRole("heading", { name: "Chatrooms", level: 1 }, firstRender)).toBeTruthy();
		await waitFor(() => expect($("[data-imessage-active-title]")?.textContent).toBe("Alpha"));
	});
});
