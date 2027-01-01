import { cleanup, fireEvent, render } from "@testing-library/react";
import { createElement, createRef } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageList } from "../src/components/messenger/MessageList";
import {
	estimateMessageRow,
	type MessageRow,
	messageExceptions,
	messageReceipt,
	messageRows,
} from "../src/components/messenger/messageRows";
import type { ChatMessage } from "../src/components/messenger/types";
import type { CloudBotRecord } from "../src/lib/api";
import type { RelaySender, RelayTarget } from "../src/lib/types";

afterEach(cleanup);

const at = (day: number, hour: number, minute = 0, second = 0, month = 6, year = 2025) =>
	new Date(year, month, day, hour, minute, second).toISOString();
/** Wednesday, 16 July 2025, in local time. */
const NOW = new Date(2025, 6, 16, 15, 0).getTime();

const MILO: RelaySender = { kind: "session", sessionId: "s-milo", device: "mini", handle: "Milo", title: "Sidebar work", project: "pika" };
const DEV: RelaySender = { kind: "bot", botId: "bot-dev", slug: "pika-dev", name: "Pika Dev" };
const YOU: RelaySender = { kind: "web" };
const DOC = "doc_ab-_cdEFgh_-ijkLMNop12";

let next = 0;
const message = (extra: Partial<ChatMessage> = {}): ChatMessage => {
	next += 1;
	return { id: `m-${next}`, seq: next, at: at(16, 9), from: MILO, notified: [], urgent: false, hops: 0, text: "Hello", ...extra };
};
const bot = (extra: Partial<CloudBotRecord> = {}): CloudBotRecord => ({
	id: "bot-dev",
	botId: "bot-dev",
	slug: "pika-dev",
	name: "Pika Dev",
	enabled: true,
	createdAt: new Date(2025, 0, 1).getTime(),
	updatedAt: new Date(2025, 0, 1).getTime(),
	...extra,
});
const REVIEWER = bot({ id: "bot-rev", botId: "bot-rev", slug: "paper-reviewer", name: "Paper Reviewer", paused: true });
const botTarget = (botId: string, slug: string, name: string): RelayTarget => ({ kind: "bot", botId, slug, name }) as RelayTarget;
const agentTarget = (handle: string): RelayTarget => ({ sessionId: `s-${handle.toLowerCase()}`, handle });
const grouped = (messages: ChatMessage[]) => messageRows(messages, { now: NOW }).map((row) => row.grouped);

function renderList(messages: ChatMessage[], props: { bots?: CloudBotRecord[]; newAfterSeq?: number; onJump?: (id: string) => void } = {}) {
	return render(
		createElement(
			MemoryRouter,
			null,
			createElement(MessageList, {
				streamRef: createRef<HTMLDivElement>(),
				messages,
				messagesById: new Map(messages.map((item) => [item.id, item])),
				canLinkSession: () => true,
				now: NOW,
				readerMode: false,
				highlightedId: null,
				expanded: new Set<string>(),
				scrolledUp: false,
				roomLoadError: null,
				retryingRoom: false,
				onRetryRoom: vi.fn(),
				dmLoadError: null,
				retryingDm: false,
				onRetryDm: vi.fn(),
				emptyConversation: null,
				bots: props.bots,
				newAfterSeq: props.newAfterSeq,
				onAtBottomChange: vi.fn(),
				onJumpLatest: vi.fn(),
				onRead: vi.fn(),
				onInspect: vi.fn(),
				onReply: vi.fn(),
				onJumpToMessage: props.onJump ?? vi.fn(),
			}),
		),
	).container;
}
const bubble = (container: HTMLElement, item: ChatMessage) => container.querySelector<HTMLElement>(`[data-imessage-bubble="${item.id}"]`)!;

describe("messageRows", () => {
	it("groups messages of one sender up to exactly 5 minutes after the previous one", () => {
		expect(
			grouped([
				message({ at: at(16, 9, 0) }),
				message({ at: at(16, 9, 5) }),
				// Counted from the previous message, not from the first one of the group.
				message({ at: at(16, 9, 10) }),
				message({ at: at(16, 9, 15, 1) }),
			]),
		).toEqual([false, true, true, false]);
	});

	it("tells senders apart by id and never by name", () => {
		const twin: RelaySender = { ...MILO, sessionId: "s-other" };
		const renamed: RelaySender = { ...MILO, handle: "Milo 2" };
		expect(grouped([message(), message({ from: twin }), message(), message({ from: renamed })])).toEqual([false, false, false, true]);
		expect(grouped([message({ from: YOU }), message({ from: YOU }), message({ from: DEV }), message({ from: DEV })])).toEqual([
			false,
			true,
			false,
			true,
		]);
	});

	it("starts a group at a reply and at midnight", () => {
		expect(grouped([message(), message({ replyTo: "m-0" }), message()])).toEqual([false, false, true]);
		expect(grouped([message({ at: at(15, 23, 59) }), message({ at: at(16, 0, 1) })])).toEqual([false, false]);
	});

	it("labels the first message of each day", () => {
		const days = messageRows(
			[
				message({ at: at(30, 12, 0, 0, 11, 2024) }),
				message({ at: at(14, 9) }),
				message({ at: at(14, 18) }),
				message({ at: at(15, 9) }),
				message({ at: at(16, 9) }),
				message({ at: at(16, 10) }),
			],
			{ now: NOW },
		).map((row) => row.day);
		expect(days).toEqual(["Mon 30 Dec 2024", "Mon 14 Jul", undefined, "Yesterday", "Today", undefined]);
	});

	it("puts New above the first unread message of somebody else, once", () => {
		const messages = [message({ seq: 10 }), message({ seq: 11, from: YOU }), message({ seq: 12 }), message({ seq: 13 })];
		const isNew = (newAfterSeq?: number | null) => messageRows(messages, { now: NOW, newAfterSeq }).map((row) => row.isNew);
		expect(isNew(10)).toEqual([false, false, true, false]);
		for (const none of [13, null, undefined]) expect(isNew(none)).toEqual([false, false, false, false]);
	});
});

describe("estimateMessageRow", () => {
	const plain: MessageRow = { grouped: false, isNew: false };
	const height = (extra: Partial<ChatMessage> = {}, row: Partial<MessageRow> = {}, expanded = false) =>
		estimateMessageRow(message(extra), { ...plain, ...row }, expanded);

	it("counts everything that belongs to the row", () => {
		expect(height()).toBe(62);
		expect(height({}, { grouped: true })).toBeLessThan(height());
		for (const row of [{ day: "Today" }, { isNew: true }]) expect(height({}, row)).toBeGreaterThan(height());
		expect(height({ notified: [agentTarget("Atlas")] })).toBeGreaterThan(height());
		expect(height({ replyTo: "m-0" })).toBeGreaterThan(height());
		expect(height({ status: "queued" })).toBeGreaterThan(height());
		expect(height({ status: "delivered" })).toBe(height());
	});

	it("counts document cards, at most three", () => {
		const withDocs = (n: number) => height({ text: ["Hello", ...Array.from({ length: n }, () => DOC)].join("\n") });
		expect(withDocs(1) - withDocs(0)).toBeGreaterThan(100);
		expect(withDocs(3) - withDocs(2)).toBe(withDocs(1) - withDocs(0));
		expect(withDocs(4) - withDocs(3)).toBe(22);
		expect(height({ text: `Hello\nhttps://pika.example/workspace/documents/${DOC}` })).toBe(withDocs(1));
		expect(height({ text: `See ${DOC}` })).toBe(height());
	});

	it("grows with the text and caps a long message until it is expanded", () => {
		const text = Array.from({ length: 40 }, (_, i) => `Line ${i}`).join("\n");
		expect(height({ text: "a\nb\nc" }) - height()).toBe(44);
		expect(height({ text }, {}, true)).toBeGreaterThan(height({ text }) + 400);
	});
});

describe("messageExceptions", () => {
	const bots = [bot(), REVIEWER];

	it("says that the hop limit was reached only when the text names another Bot", () => {
		const line = ["Hop limit reached. This message woke no Bots."];
		expect(messageExceptions(message({ hops: 4, text: "@pika-dev go on" }), bots)).toEqual(line);
		expect(messageExceptions(message({ hops: 3, text: "@pika-dev go on" }), bots)).toEqual([]);
		expect(messageExceptions(message({ hops: 4, text: "No names, `@pika-dev`" }), bots)).toEqual([]);
		expect(messageExceptions(message({ hops: 4, text: "@nobody" }), bots)).toEqual([]);
		expect(messageExceptions(message({ hops: 4, from: DEV, text: "I am @pika-dev" }), bots)).toEqual([]);
		expect(messageExceptions(message({ hops: 4, from: DEV, text: "@Paper-Reviewer your turn" }), bots)).toEqual(line);
	});

	it("names the Bots of an own message that were not woken", () => {
		const own = { from: YOU, text: "@pika-dev and @paper-reviewer, please look." };
		expect(messageExceptions(message({ ...own, notified: [botTarget("bot-dev", "pika-dev", "Pika Dev")] }), bots)).toEqual([
			"Paper Reviewer was not woken.",
		]);
		expect(messageExceptions(message(own), bots)).toEqual(["Pika Dev was not woken.", "Paper Reviewer was not woken."]);
		expect(messageExceptions(message({ ...own, from: MILO }), bots)).toEqual([]);
	});

	it("ignores Bots that were created later, direct messages, and history without receipts", () => {
		const own = { from: YOU, text: "@paper-reviewer hello" };
		expect(messageExceptions(message(own), [{ ...REVIEWER, createdAt: Date.parse(at(16, 9)) + 1 }])).toEqual([]);
		expect(messageExceptions(message({ ...own, to: agentTarget("Atlas") }), bots)).toEqual([]);
		expect(messageExceptions(message({ ...own, notified: undefined }), bots)).toEqual([]);
	});
});

describe("receipts in the stream", () => {
	const woke = botTarget("bot-dev", "pika-dev", "Pika Dev");
	const receiptOf = (extra: Partial<ChatMessage>) => {
		const item = message(extra);
		return bubble(renderList([item]), item).querySelector<HTMLElement>("[data-notified]");
	};

	it("says who was woken and who was notified, and nothing when nobody was", () => {
		expect(messageReceipt(message())).toBeUndefined();
		expect(receiptOf({})).toBeNull();
		expect(receiptOf({ urgent: true })).toBeNull();
		expect(receiptOf({ notified: [woke, botTarget("bot-ci", "ci-watcher", "CI Watcher")] })?.textContent).toBe("Woke Pika Dev, CI Watcher");
		expect(receiptOf({ notified: [agentTarget("Atlas")] })?.textContent).toBe("Notified Atlas");
		const both = receiptOf({ notified: [agentTarget("Atlas"), woke], urgent: true })!;
		expect(both.textContent).toBe("Woke Pika Dev · Notified Atlas · Urgent");
		expect(both.querySelector('[data-notified-bot="pika-dev"]')?.textContent).toBe("Pika Dev");
	});

	it("shortens more than three names and keeps all of them in the title", () => {
		const three = ["Atlas", "Juno", "Nora"].map(agentTarget);
		expect(receiptOf({ notified: three })?.textContent).toBe("Notified Atlas, Juno, Nora");
		const four = receiptOf({ notified: [...three, agentTarget("Rhea")] })!;
		expect(four.textContent).toBe("Notified Atlas, Juno and 2 others");
		expect(four.title).toBe("Notified Atlas, Juno, Nora, Rhea");
	});
});

describe("rows in the stream", () => {
	it("gives a group one face and one name, and keeps internal facts out of it", () => {
		const first = message({ hops: 2, urgent: true });
		const second = message({ at: at(16, 9, 2) });
		const third = message({ from: DEV, at: at(16, 9, 3) });
		const container = renderList([first, second, third]);
		expect(container.querySelectorAll("[data-sender-avatar]")).toHaveLength(2);
		expect(bubble(container, first).querySelector("[data-sender]")?.getAttribute("href")).toBe("/s/s-milo");
		expect(bubble(container, first).textContent).toBe("TodayMilo09:00Hello");
		expect(bubble(container, second).querySelector("[data-imessage-msg-head]")).toBeNull();
		expect(bubble(container, second).querySelector("time")?.textContent).toBe("09:02");
		expect(bubble(container, third).querySelector("[data-sender-bot-slug]")?.textContent).toBe("@pika-dev");
	});

	it("draws the day label, the New line and the exception lines inside the row they belong to", () => {
		const read = message({ seq: 1, at: at(15, 9) });
		const unread = message({ seq: 2, from: YOU, text: "@paper-reviewer hello" });
		const last = message({ seq: 3, at: at(16, 9, 1) });
		const container = renderList([read, unread, last], { bots: [REVIEWER], newAfterSeq: 1 });
		expect([...container.querySelectorAll("[data-day-label]")].map((node) => node.textContent)).toEqual(["Yesterday", "Today"]);
		expect(bubble(container, last).querySelector("[data-new-line]")?.textContent).toBe("New");
		expect(container.querySelectorAll("[data-new-line]")).toHaveLength(1);
		expect(bubble(container, unread).querySelector("[data-message-exception]")?.textContent).toBe("Paper Reviewer was not woken.");
	});

	it("jumps to the parent of a reply, and says so when the parent is not loaded", () => {
		const onJump = vi.fn();
		const parent = message({ text: "\n## First line\nSecond line" });
		const reply = message({ replyTo: parent.id });
		const orphan = message({ replyTo: "m-gone" });
		const container = renderList([parent, reply, orphan], { onJump });
		const context = bubble(container, reply).querySelector<HTMLElement>("[data-imessage-reply-context]")!;
		expect(context.textContent).toBe("replying to MiloFirst line");
		fireEvent.click(context.querySelector("button")!);
		expect(onJump).toHaveBeenCalledWith(parent.id);
		const gone = bubble(container, orphan).querySelector<HTMLElement>("[data-imessage-reply-context]")!;
		expect(gone.textContent).toBe("Reply to an earlier message");
		expect(gone.querySelector("button")).toBeNull();
	});

	it("keeps only the unusual deliveries of a direct message and no recipient in the head", () => {
		const to = agentTarget("Nora");
		const sent = message({ notified: undefined, to, status: "delivered" });
		const waiting = message({ notified: undefined, to, status: "queued", at: at(16, 10) });
		const container = renderList([sent, waiting]);
		expect(bubble(container, sent).textContent).toBe("TodayMilo09:00Hello");
		expect(bubble(container, waiting).textContent).toBe("Milo10:00HelloQueued");
	});

	it("does not show a document id that the cut of a long message broke", () => {
		const item = message({ text: `${"word ".repeat(135)}\nhttps://pika.example/workspace/documents/${DOC} and more` });
		const body = bubble(renderList([item]), item).querySelector("[data-message-body]")!;
		expect(body.textContent).toContain("…");
		expect(body.textContent).not.toMatch(/doc_|https/);
	});
});
