/**
 * Who a room message will reach, before it is sent. It follows `match_room_mention` and the Bot rule of
 * `crates/pika-backend/src/ws_hub/delivery.rs`. It is a forecast: the server's answer stays the truth.
 */
import type { CloudBotRecord } from "../../lib/api";
import { findMentions } from "../../lib/mentions";
import type { RelayRoom, RelayRoomMember } from "../../lib/types";

/** `MIN_PREFIX_CHARS` of the server. */
const MIN_PREFIX_CHARS = 8;
const RESERVED = new Set(["*", "all", "everyone"]);

/** The server folds ASCII letters only. */
const lower = (value: string): string => value.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
const same = (value: string | undefined, token: string): boolean => value !== undefined && lower(value) === lower(token);

export type MentionMatch =
	| { kind: "everyone" }
	| { kind: "member"; member: RelayRoomMember }
	| { kind: "ambiguous"; members: RelayRoomMember[] }
	| { kind: "nobody" };

export interface WakeForecast {
	wakes: { botId: string; name: string }[];
	notifies: RelayRoomMember[];
	resting: { name: string; why: "paused" | "disabled" }[];
}

function inProject(project: string | undefined, token: string): boolean {
	if (!project) return false;
	return same(project, token) || lower(project.trim().replace(/\s/g, "-")) === lower(token) || project.replaceAll(" ", "_") === token;
}

const newer = (a: RelayRoomMember, b: RelayRoomMember): RelayRoomMember => {
	const joined = (Date.parse(b.joinedAt) || 0) - (Date.parse(a.joinedAt) || 0);
	return joined > 0 || (joined === 0 && b.sessionId > a.sessionId) ? b : a;
};

/** What `token` names among `members`, by the first rule that matches. */
export function matchRoomMention(token: string, members: readonly RelayRoomMember[]): MentionMatch {
	if (RESERVED.has(lower(token))) return { kind: "everyone" };
	const ofProject = members.filter((member) => inProject(member.project, token));
	const named =
		members.find((member) => same(member.handle, token)) ??
		members.find((member) => same(member.sessionId, token)) ??
		(ofProject.length > 0 ? ofProject.reduce(newer) : undefined);
	if (named) return { kind: "member", member: named };
	if (token.length < MIN_PREFIX_CHARS) return { kind: "nobody" };
	const matched = members.filter((member) => same(member.sessionId.slice(0, token.length), token));
	if (matched.length === 0) return { kind: "nobody" };
	return matched.length === 1 ? { kind: "member", member: matched[0]! } : { kind: "ambiguous", members: matched };
}

/** The tokens of a message: the selected ones, then those of its text, each once. */
export function mentionTokens(text: string, selected: Iterable<string>): string[] {
	const tokens = new Map<string, string>();
	for (const token of [...selected, ...findMentions(text).map((mention) => mention.token)]) {
		if (!tokens.has(lower(token))) tokens.set(lower(token), token);
	}
	return [...tokens.values()];
}

export function forecastWake(text: string, selected: Iterable<string>, room: RelayRoom, bots: readonly CloudBotRecord[]): WakeForecast {
	const tokens = mentionTokens(text, selected);
	const matches = tokens.map((token) => matchRoomMention(token, room.members));
	const everyone = matches.some((match) => match.kind === "everyone");
	const named = new Set(matches.flatMap((match) => (match.kind === "member" ? [match.member.sessionId] : [])));

	// Bots are matched on their own, so one token can reach an agent and a Bot.
	const wakes: WakeForecast["wakes"] = [];
	const resting: WakeForecast["resting"] = [];
	const seen = new Set<string>();
	for (const token of tokens) {
		if (RESERVED.has(lower(token))) continue;
		const bot = bots.find((item) => item.slug && same(item.slug.trim(), token.trim()));
		if (!bot || seen.has(bot.id)) continue;
		seen.add(bot.id);
		const name = bot.name?.trim() || bot.slug;
		if (bot.paused) resting.push({ name, why: "paused" });
		else if (!bot.enabled) resting.push({ name, why: "disabled" });
		else wakes.push({ botId: bot.id, name });
	}
	return { wakes, notifies: room.members.filter((member) => everyone || named.has(member.sessionId)), resting };
}
