/** What the rows of the message stream say about each other: groups, days, the first unread one. Pure, because the list is virtualised. */
import type { CloudBotRecord } from "../../lib/api";
import { addressedDocument, DOCUMENT_ID, MAX_DOCUMENT_CARDS } from "../../lib/documentRefs";
import { findMentions } from "../../lib/mentions";
import { messageShape } from "../../lib/relay";
import type { RelaySender, RelayTarget } from "../../lib/types";
import { isBotTarget, MAX_BOT_ROOM_HOPS } from "./helpers";
import type { ChatMessage } from "./types";

/** A message joins the group above it when at most this much time passed since the previous one. */
export const GROUP_MS = 5 * 60_000;

export interface MessageRow {
	/** It continues the group above it, so it has no face and no name of its own. */
	grouped: boolean;
	/** The label of its day, on the first message of the day. */
	day?: string;
	/** The first unread message, with the `New` line above it. */
	isNew: boolean;
}

const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const WEEKDAY = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const MONTH = new Intl.DateTimeFormat("en-US", { month: "short" });

/** `HH:MM` in local time; empty for a time that cannot be read. */
export function clockOf(at: string): string {
	const time = Date.parse(at);
	return Number.isNaN(time) ? "" : CLOCK.format(time);
}

/** Who sent it, by id: two senders can have the same name. */
export function senderKey(sender: RelaySender): string {
	if (sender.kind === "web") return "web";
	return sender.kind === "bot" ? `bot:${sender.botId}` : `session:${sender.sessionId}`;
}

function dayLabel(date: Date, now: Date): string {
	const day = date.toDateString();
	if (day === now.toDateString()) return "Today";
	if (day === new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()) return "Yesterday";
	const label = `${WEEKDAY.format(date)} ${date.getDate()} ${MONTH.format(date)}`;
	return date.getFullYear() === now.getFullYear() ? label : `${label} ${date.getFullYear()}`;
}

export function messageRows(
	messages: readonly ChatMessage[],
	{ now, newAfterSeq }: { now: number; newAfterSeq?: number | null },
): MessageRow[] {
	const today = new Date(now);
	const firstNew =
		newAfterSeq === undefined || newAfterSeq === null
			? -1
			: messages.findIndex((message) => message.seq !== undefined && message.seq > newAfterSeq && message.from.kind !== "web");
	let previous: { key: string; time: number; day: string } | undefined;
	return messages.map((message, index) => {
		const date = new Date(message.at);
		const time = date.getTime();
		const current = { key: senderKey(message.from), time, day: Number.isNaN(time) ? "" : date.toDateString() };
		const before = previous;
		previous = current;
		const grouped =
			before !== undefined &&
			before.key === current.key &&
			before.day === current.day &&
			current.time - before.time <= GROUP_MS &&
			!message.replyTo;
		return {
			grouped,
			...(current.day && current.day !== before?.day ? { day: dayLabel(date, today) } : {}),
			isNew: index === firstNew,
		};
	});
}

/** The Bots whose active slug the text names, without those that did not exist yet and without the sender. */
function namedBots(message: ChatMessage, bots: readonly CloudBotRecord[]): CloudBotRecord[] {
	const tokens = new Set(findMentions(message.text).map((mention) => mention.token.toLowerCase()));
	if (tokens.size === 0) return [];
	const sentAt = Date.parse(message.at);
	const sender = message.from.kind === "bot" ? message.from.botId : undefined;
	return bots.filter((bot) => {
		const slug = bot.slug?.trim().toLowerCase();
		return Boolean(slug) && tokens.has(slug) && (bot.botId ?? bot.id) !== sender && !(bot.createdAt > sentAt);
	});
}

/**
 * What did not happen although the text asked for it, in words. The history keeps no reason, so this is derived from the
 * Bots named in the text and those that were notified.
 */
export function messageExceptions(message: ChatMessage, bots: readonly CloudBotRecord[]): string[] {
	const { notified } = message;
	if (!notified || message.to) return [];
	const overLimit = message.hops > MAX_BOT_ROOM_HOPS;
	if (!overLimit && message.from.kind !== "web") return [];
	const woken = notified.filter(isBotTarget);
	const missed = namedBots(message, bots).filter(
		(bot) => !woken.some((target) => (target.botId ? target.botId === (bot.botId ?? bot.id) : target.slug === bot.slug)),
	);
	if (missed.length === 0) return [];
	if (overLimit && woken.length === 0) return ["Hop limit reached. This message woke no Bots."];
	return message.from.kind === "web" ? missed.map((bot) => `${bot.name?.trim() || `@${bot.slug}`} was not woken.`) : [];
}

export interface MessageReceipt {
	woke: RelayTarget[];
	notified: RelayTarget[];
}

/** Whom a message reached; undefined when nobody, because then nothing is said. */
export function messageReceipt(message: ChatMessage): MessageReceipt | undefined {
	if (!message.notified || message.notified.length === 0) return undefined;
	return {
		woke: message.notified.filter(isBotTarget),
		notified: message.notified.filter((target) => !isBotTarget(target)),
	};
}

const LINE = 22;
const CHARS_PER_LINE = 100;
/** A card with its excerpt, and the space above it. */
const CARD = 117;
/** The visible part of a long message, and its `Read in full` row. */
const PREVIEW = 200;
const READ_ROW = 40;
/** The day label and the `New` line: 20 and the 12 below. */
const LABEL = 32;

const isCardLine = (line: string): boolean => {
	const address = line.trim().replace(/^<|>$/g, "");
	return addressedDocument(address) !== undefined || DOCUMENT_ID.test(address.replace(/^https?:\/\/\S+\/workspace\/documents\//, ""));
};

/** The height of a row before it is measured, with everything that belongs to its `li`. */
export function estimateMessageRow(message: ChatMessage | undefined, row: MessageRow | undefined, expanded: boolean): number {
	if (!message) return 64;
	let height = row?.grouped ? (row.isNew ? 20 : 12) : 40;
	if (row?.day) height += LABEL;
	if (row?.isNew) height += LABEL;
	if (message.replyTo) height += LINE;

	let cards = 0;
	let lines = 0;
	for (const line of message.text.split("\n")) {
		if (cards < MAX_DOCUMENT_CARDS && isCardLine(line)) cards += 1;
		else lines += Math.max(1, Math.ceil(line.length / CHARS_PER_LINE));
	}
	const body = lines * LINE + cards * CARD;
	height += messageShape(message.text).long ? (expanded ? body : Math.min(PREVIEW, body)) + READ_ROW : body;

	if (messageReceipt(message)) height += 30;
	if (message.status && message.status !== "delivered") height += 30;
	return height;
}
