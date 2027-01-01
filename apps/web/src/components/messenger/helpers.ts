import { ApiError, apiErrorCode, type CloudBotRecord } from "../../lib/api";
import { deviceLabel } from "../../lib/devices";
import { openMention } from "../../lib/mentions";
import { bareModelOf } from "../../lib/model";
import { plainLine, reasonMessage, relayName, relayTitle, sessionLabel, shortReason } from "../../lib/relay";
import type {
	LogicalProject,
	OnlineSession,
	RelayEvent,
	RelayRoom,
	RelayRoomMember,
	RelayRoomMessage,
	RelaySender,
	RelayTarget,
	SessionSummary,
} from "../../lib/types";
import { botFaceSlots } from "../../nodes/workspace/bots/botActivity";
import type { ChatMessage, DmThread, MentionCandidate, PeerState, RoomBot, RoomThread, ThreadItem, ThreadSelection } from "./types";

export const ROOM_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** Room history window fetched from the server; auto-scroll must keep firing once a room stays at this cap. */
export const MAX_ROOM_MESSAGES = 150;
/** Server-enforced `#room` Cloud Bot wake ceiling (`RFC-016` §5.1): `hops > 3` posts visibly without waking Bots. */
export const MAX_BOT_ROOM_HOPS = 3;
/** From this width the room has a right slot; below it, what stands there opens in a `Sheet`, and Show all expands in place. */
export const READER_QUERY = "(min-width: 1280px)";
/** How close to the bottom the conversation must be for a new message to keep it pinned there. */
export const STICK_PX = 80;
const REFUSED_STATUSES = new Set([400, 403, 404, 409, 413, 429]);

export function relayReasonMessage(reason: string): string {
	if (reason === "bot_dm_not_supported") {
		return "Direct messages to Cloud Bots are not supported. Coordinate via #room with @<slug> instead.";
	}
	return reasonMessage(reason);
}

export function relayShortReason(reason: string | undefined): string {
	if (reason === "bot_dm_not_supported") return "bot DM not supported";
	return shortReason(reason);
}

export function formatError(cause: unknown): string {
	if (cause instanceof ApiError && REFUSED_STATUSES.has(cause.status)) {
		return relayReasonMessage(apiErrorCode(cause) ?? cause.message);
	}
	return cause instanceof Error ? cause.message : String(cause);
}

export const STATE_WORD: Record<PeerState, string> = { busy: "Busy", idle: "Idle", offline: "Offline" };

export function isBotTarget(target: Pick<RelayTarget, "kind" | "botId" | "sessionId">): boolean {
	return target.kind === "bot" || Boolean(target.botId && !target.sessionId);
}

export function isBotPaused(bot: Pick<CloudBotRecord, "paused" | "enabled">): boolean {
	return Boolean(bot.paused || !bot.enabled);
}

export function suppressedBotReasonLabel(reason: string): string {
	switch (reason) {
		case "bot_paused":
			return "paused";
		case "bot_disabled":
			return "disabled";
		case "max_hops_exceeded":
			return "hop limit reached";
		case "rate_limited":
			return "rate limited";
		default:
			return reason.replace(/_/g, " ");
	}
}

/**
 * Resolves a room's decoupled logical `Project` ID (`projectId`, or a non-physical logical ID stored in
 * `projectKey`). Strictly ignores physical checkout keys (`repo:...`, `local:...`).
 */
export function roomLogicalProjectId(room: Pick<RelayRoom, "projectId" | "projectKey">): string | null {
	const direct = room.projectId?.trim();
	if (direct) return direct;
	const fallback = room.projectKey?.trim();
	if (fallback && !fallback.includes(":")) return fallback;
	return null;
}

export function projectDisplayName(project: Pick<LogicalProject, "id" | "name">): string {
	return project.name?.trim() || project.id;
}

export function senderName(sender: RelaySender): string {
	if (sender.kind === "web") return "You";
	if (sender.kind === "bot") return sender.name || (sender.slug ? `@${sender.slug}` : sender.botId);
	return relayName(sender);
}

export function senderDetailLabel(sender: RelaySender): string {
	if (sender.kind === "web") return "You (web)";
	if (sender.kind === "bot") {
		const slug = sender.slug ? `@${sender.slug}` : sender.botId;
		return sender.name ? `${sender.name} (${slug})` : slug;
	}
	return `${sessionLabel(sender)} on ${deviceLabel(sender)}`;
}

export function memberDevice(target: { device?: string; deviceName?: string }): string {
	return target.device ? deviceLabel({ device: target.device, deviceName: target.deviceName }) : "";
}

export function targetDisplayName(target: RelayTarget): string {
	if (isBotTarget(target)) {
		const slug = target.slug ? `@${target.slug}` : (target.botId ?? "bot");
		return target.name ? `${target.name} (${slug})` : slug;
	}
	return relayName(target);
}

export function names(targets: readonly RelayTarget[]): string {
	return targets.map(targetDisplayName).join(", ");
}

export function isManagedRoom(room: Pick<RelayRoom, "kind"> | undefined): boolean {
	return room?.kind === "workspace" || room?.kind === "project";
}

/**
 * RFC-008 §4.5: `#proj-*` Project Peer Rooms show in the sidebar when `>= 2` peers are active
 * or the room has messages/unread activity (or is explicitly selected via URL).
 */
export function isProjectRoomVisible(room: RelayRoom, selectedRoomName?: string): boolean {
	if (room.kind !== "project") return true;
	if (selectedRoomName && room.name === selectedRoomName) return true;
	if (room.archivedAt) return false;
	const activeCount = room.members.filter((m) => m.online || m.state !== "offline").length;
	return activeCount >= 2 || room.messageCount > 0 || Boolean(room.lastMessage);
}

function shortMemberCwd(cwd: string | undefined): string {
	if (!cwd) return "";
	const clean = cwd.trim().replace(/\/+$/, "");
	if (!clean) return "";
	const parts = clean.split("/").filter(Boolean);
	if (parts.length <= 2) return clean;
	return `…/${parts.slice(-2).join("/")}`;
}

export function memberLocation(member: Pick<RelayRoomMember, "project" | "device" | "deviceName" | "cwd">): string {
	return [member.project, memberDevice(member), shortMemberCwd(member.cwd)].filter(Boolean).join(" · ");
}

export function mentionTokenOf(member: RelayRoomMember): string {
	return member.handle || member.sessionId;
}

export function threadSelectionKey(selection: ThreadSelection | null): string {
	if (!selection) return "";
	return selection.kind === "room" ? `room:${selection.room}` : `dm:${selection.sessionId}`;
}

/** Whether a 1:1 DM thread should appear in the resting Chatrooms sidebar (has Relay messages or is explicitly open). */
export function isActiveDmThread(dm: Pick<DmThread, "sessionId" | "lastAt">, selectedDmId?: string | null): boolean {
	return dm.lastAt > 0 || (Boolean(selectedDmId) && dm.sessionId === selectedDmId);
}

export function buildThreads({
	sessions,
	events,
	rooms,
	allRooms,
	requestedDmId,
	dmSession,
}: {
	sessions: readonly OnlineSession[];
	events: readonly RelayEvent[];
	rooms: readonly RelayRoom[];
	allRooms?: readonly RelayRoom[];
	requestedDmId: string | null;
	dmSession?: SessionSummary;
}): ThreadItem[] {
	const dmMap = new Map<string, DmThread>();
	for (const s of sessions) {
		dmMap.set(s.id, {
			kind: "dm",
			key: `dm:${s.id}`,
			sessionId: s.id,
			label: relayName(s),
			title: relayTitle(s),
			named: Boolean(s.handle || s.name || s.title),
			device: deviceLabel(s),
			project: s.project || "—",
			model: bareModelOf(s.model),
			state: s.state,
			recorded: s.recorded,
			lastAt: 0,
			preview: "",
		});
	}
	for (const ev of events) {
		if (ev.room || ev.to.sessionId.startsWith("#")) continue;
		const at = Date.parse(ev.at) || 0;
		const line = `${senderName(ev.from)}: ${plainLine(ev.text)}`;
		const peers: { id: string; meta: RelayTarget }[] = [{ id: ev.to.sessionId, meta: ev.to }];
		if (ev.from.kind === "session") peers.push({ id: ev.from.sessionId, meta: ev.from });
		for (const { id, meta } of peers) {
			let thread = dmMap.get(id);
			if (!thread) {
				thread = {
					kind: "dm",
					key: `dm:${id}`,
					sessionId: id,
					label: relayName({ ...meta, sessionId: id }),
					title: relayTitle(meta),
					named: Boolean(meta.handle || meta.name || meta.title),
					device: meta.device ? deviceLabel({ device: meta.device, deviceName: meta.deviceName }) : "",
					project: meta.project || "—",
					state: "offline",
					recorded: false,
					lastAt: 0,
					preview: "",
				};
				dmMap.set(id, thread);
			}
			if (at >= thread.lastAt) {
				thread.lastAt = at;
				thread.preview = line;
			}
		}
	}
	if (requestedDmId && !dmMap.has(requestedDmId)) {
		// Only relay knows handles, so an offline session's comes from a room it is in.
		const handle = (allRooms ?? rooms).flatMap((r) => r.members).find((m) => m.sessionId === requestedDmId)?.handle;
		const session = { sessionId: requestedDmId, title: dmSession?.title, handle };
		dmMap.set(requestedDmId, {
			kind: "dm",
			key: `dm:${requestedDmId}`,
			sessionId: requestedDmId,
			label: relayName(session),
			title: relayTitle(session),
			named: Boolean(handle || dmSession?.title),
			device: dmSession ? deviceLabel(dmSession) : "",
			project: dmSession?.project || "—",
			model: dmSession?.models[0] ? bareModelOf(dmSession.models[0]) : undefined,
			state: "offline",
			recorded: Boolean(dmSession),
			lastAt: 0,
			preview: "",
		});
	}
	const byRecent = (a: ThreadItem, b: ThreadItem) => b.lastAt - a.lastAt || a.key.localeCompare(b.key);
	const roomThreads: RoomThread[] = rooms.map((r) => ({
		kind: "room",
		key: `room:${r.name}`,
		room: r,
		lastAt: Date.parse(r.lastMessage?.at ?? r.updatedAt) || Date.parse(r.createdAt) || 0,
		preview: r.lastMessage ? `${senderName(r.lastMessage.from)}: ${plainLine(r.lastMessage.text)}` : r.topic || "",
	}));
	return [...roomThreads.sort(byRecent), ...[...dmMap.values()].sort(byRecent)];
}

export function filterThreads(
	threads: readonly ThreadItem[],
	search: string,
	projectsById?: ReadonlyMap<string, LogicalProject>,
): ThreadItem[] {
	const q = search.trim().toLowerCase().replace(/^[#@]/, "");
	if (!q) return [...threads];
	return threads.filter((item) => {
		if (item.kind === "room") {
			const pid = roomLogicalProjectId(item.room);
			const project = pid ? projectsById?.get(pid) : undefined;
			const projectName = project ? projectDisplayName(project) : pid;
			return (
				item.room.name.toLowerCase().includes(q) ||
				(item.room.topic?.toLowerCase().includes(q) ?? false) ||
				(projectName?.toLowerCase().includes(q) ?? false) ||
				item.room.members.some(
					(m) =>
						m.sessionId.toLowerCase().includes(q) ||
						(m.handle?.toLowerCase().includes(q) ?? false) ||
						sessionLabel(m).toLowerCase().includes(q) ||
						(m.project?.toLowerCase().includes(q) ?? false),
				)
			);
		}
		return (
			item.label.toLowerCase().includes(q) ||
			(item.title?.toLowerCase().includes(q) ?? false) ||
			item.sessionId.toLowerCase().includes(q) ||
			item.project.toLowerCase().includes(q) ||
			item.device.toLowerCase().includes(q)
		);
	});
}

/** Merges room pages by `seq`, the newest page winning a repeated seq, oldest first. */
export function mergeRoomMessages(...pages: readonly (readonly RelayRoomMessage[])[]): RelayRoomMessage[] {
	const bySeq = new Map<number, RelayRoomMessage>();
	for (const page of pages) for (const message of page) bySeq.set(message.seq, message);
	return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function buildChatMessages({
	selection,
	roomMessages,
	events,
}: {
	selection: ThreadSelection | null;
	roomMessages?: readonly RelayRoomMessage[];
	events: readonly RelayEvent[];
}): ChatMessage[] {
	if (selection?.kind === "room") {
		const posts = roomMessages ?? [];
		return posts.map((m) => ({
			id: m.id,
			seq: m.seq,
			at: m.at,
			from: m.from,
			mentions: m.mentions,
			notified: m.notified,
			urgent: m.urgent,
			replyTo: m.replyTo,
			hops: m.hops,
			text: m.text,
		}));
	}
	if (selection?.kind !== "dm") return [];
	const sid = selection.sessionId;
	return events
		.filter(
			(ev) =>
				!ev.room &&
				!ev.to.sessionId.startsWith("#") &&
				(ev.to.sessionId === sid || (ev.from.kind === "session" && ev.from.sessionId === sid)),
		)
		.map((ev) => ({
			id: ev.id,
			at: ev.at,
			from: ev.from,
			to: ev.to,
			status: ev.status,
			reason: ev.reason,
			deliveredAt: ev.deliveredAt,
			urgent: ev.urgent,
			replyTo: ev.replyTo,
			hops: ev.hops,
			text: ev.text,
		}))
		.reverse();
}

export function detectActiveMention(
	text: string,
	cursorPos: number,
	dismissedMentionAt: number | null,
): { query: string; atIndex: number } | null {
	const mention = openMention(text.slice(0, cursorPos));
	if (!mention || mention.index === dismissedMentionAt) return null;
	return { query: mention.query, atIndex: mention.index };
}

/** The Bots of the loaded history, each once, as the catalogue knows them now. */
export function roomBotsOf(messages: readonly ChatMessage[], bots: readonly CloudBotRecord[]): RoomBot[] {
	const slots = botFaceSlots(bots);
	const found = new Map<string, RoomBot>();
	const add = (botId: string | undefined, slug: string | undefined, name: string | undefined) => {
		if (!botId || found.has(botId)) return;
		const known = bots.find((bot) => (bot.botId ?? bot.id) === botId);
		const present = known?.slug.trim() || slug?.replace(/^@/, "");
		found.set(botId, {
			botId,
			...(present ? { slug: present } : {}),
			name: known?.name?.trim() || name?.trim() || present || botId,
			paused: known ? isBotPaused(known) : false,
			slot: known && slots.get(known.id),
		});
	};
	for (const { from, notified } of messages) {
		if (from.kind === "bot") add(from.botId, from.slug, from.name);
		for (const target of notified ?? []) if (isBotTarget(target)) add(target.botId, target.slug, target.name);
	}
	return [...found.values()];
}

const EVERYONE_TOKENS = ["all", "everyone"];

export function buildMentionCandidates(room: RelayRoom, query: string, bots: readonly CloudBotRecord[] = []): MentionCandidate[] {
	const q = query.toLowerCase();
	const slots = botFaceSlots(bots);
	const botCandidates = [...bots]
		.filter((bot) => Boolean(bot.slug?.trim()))
		.sort((a, b) => a.slug.localeCompare(b.slug))
		.map((bot): MentionCandidate => {
			const slug = bot.slug.trim();
			return {
				kind: "bot",
				token: slug,
				label: bot.name?.trim() || slug,
				detail: `@${slug}`,
				representative: false,
				paused: isBotPaused(bot),
				botId: bot.botId ?? bot.id,
				slot: slots.get(bot.id),
			};
		});
	const agents = room.members.map(
		(member): MentionCandidate => ({
			kind: "agent",
			token: mentionTokenOf(member),
			label: relayName(member),
			detail: relayTitle(member) ?? "",
			representative: member.sessionId === room.representative,
			search: [member.name, member.title, member.project, memberDevice(member)].filter(Boolean).join(" "),
			sessionId: member.sessionId,
		}),
	);
	const everyone: MentionCandidate = {
		kind: "broadcast",
		token: "all",
		label: "Everyone",
		detail: `${agents.length === 1 ? "1 agent" : `All ${agents.length} agents`}. Never wakes Bots`,
		representative: false,
	};
	const resting: MentionCandidate[] = [
		...botCandidates.filter((bot) => !bot.paused),
		...agents,
		...(agents.length > 0 ? [everyone] : []),
		...botCandidates.filter((bot) => bot.paused),
	];
	if (!q) return resting;
	const starts = (item: MentionCandidate) =>
		item.kind === "broadcast" ? EVERYONE_TOKENS.some((token) => token.startsWith(q)) : item.token.toLowerCase().startsWith(q);
	const holds = (item: MentionCandidate) =>
		item.kind !== "broadcast" && [item.token, item.label, item.detail, item.search ?? ""].some((words) => words.toLowerCase().includes(q));
	// Tokens that start with the query come first, so Enter after `@ro` picks Rosa over matches of other words.
	return [...resting.filter(starts), ...resting.filter((item) => !starts(item) && holds(item))];
}
