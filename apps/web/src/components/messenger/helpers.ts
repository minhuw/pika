import { ApiError, apiErrorCode, type CloudBotRecord } from "../../lib/api";
import { deviceLabel } from "../../lib/devices";
import { openMention } from "../../lib/mentions";
import { bareModelOf } from "../../lib/model";
import { plainLine, reasonMessage, relayName, relayTitle, sessionLabel, shortReason } from "../../lib/relay";
import type {
	BotPreset,
	LogicalProject,
	OnlineSession,
	RelayBotTarget,
	RelayEvent,
	RelayRoom,
	RelayRoomMember,
	RelayRoomMessage,
	RelaySender,
	RelaySuppressedBot,
	RelayTarget,
	SessionSummary,
} from "../../lib/types";
import type {
	ChatMessage,
	DmThread,
	MentionCandidate,
	PeerState,
	RoomThread,
	ThreadItem,
	ThreadSelection,
} from "./types";

export const ROOM_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** Room history window fetched from the server; auto-scroll must keep firing once a room stays at this cap. */
export const MAX_ROOM_MESSAGES = 150;
/** Server-enforced `#room` Cloud Bot wake ceiling (`RFC-016` §5.1): `hops > 3` posts visibly without waking Bots. */
export const MAX_BOT_ROOM_HOPS = 3;
/** From this width a long message opens in a reader beside the conversation; below it, Show all expands in place. */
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

export const FIELD =
	"mt-1 block h-7 w-full rounded-sm border border-line-strong bg-raised px-2.5 text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph";

export function isBotTarget(target: Pick<RelayTarget, "kind" | "botId" | "sessionId">): boolean {
	return target.kind === "bot" || Boolean(target.botId && !target.sessionId);
}

export function isBotPaused(bot: Pick<CloudBotRecord, "paused" | "enabled">): boolean {
	return Boolean(bot.paused || !bot.enabled);
}

export function botPresetLabel(preset: BotPreset | undefined): string {
	return preset ?? "reader";
}

export function suppressedBotReasonLabel(reason: string): string {
	switch (reason) {
		case "bot_paused":
			return "paused";
		case "bot_disabled":
			return "disabled";
		case "max_hops_exceeded":
			return "hop limit";
		case "rate_limited":
			return "rate limited";
		default:
			return reason.replace(/_/g, " ");
	}
}

export function formatBotRoutingSummary(
	wokenBots: readonly RelayBotTarget[],
	suppressedBots: readonly RelaySuppressedBot[],
): { wokenText: string | null; suppressedText: string | null } {
	const wokenText =
		wokenBots.length > 0
			? `Woke ${wokenBots.map((bot) => `@${bot.slug.replace(/^@/, "")}`).join(", ")}`
			: null;
	const suppressedText =
		suppressedBots.length > 0
			? `Suppressed ${suppressedBots
					.map((bot) => `@${bot.slug.replace(/^@/, "")} (${suppressedBotReasonLabel(bot.reason)})`)
					.join(", ")}`
			: null;
	return { wokenText, suppressedText };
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

export function senderWhere(sender: RelaySender): string {
	if (sender.kind === "web" || sender.kind === "bot") return "";
	return [sender.project, deviceLabel(sender)].filter(Boolean).join(" · ");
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
		const slug = target.slug ? `@${target.slug}` : target.botId ?? "bot";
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

export function roomKindOf(room: Pick<RelayRoom, "kind">): "workspace" | "project" | "custom" {
	if (room.kind === "workspace" || room.kind === "project") return room.kind;
	return "custom";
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
		preview: r.lastMessage
			? `${senderName(r.lastMessage.from)}: ${plainLine(r.lastMessage.text)}`
			: r.topic || "",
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
				item.room.name.toLowerCase().includes(q)
				|| (item.room.topic?.toLowerCase().includes(q) ?? false)
				|| (projectName?.toLowerCase().includes(q) ?? false)
				|| item.room.members.some(
					(m) =>
						m.sessionId.toLowerCase().includes(q)
						|| (m.handle?.toLowerCase().includes(q) ?? false)
						|| sessionLabel(m).toLowerCase().includes(q)
						|| (m.project?.toLowerCase().includes(q) ?? false),
				)
			);
		}
		return (
			item.label.toLowerCase().includes(q)
			|| (item.title?.toLowerCase().includes(q) ?? false)
			|| item.sessionId.toLowerCase().includes(q)
			|| item.project.toLowerCase().includes(q)
			|| item.device.toLowerCase().includes(q)
		);
	});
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
				!ev.room
				&& !ev.to.sessionId.startsWith("#")
				&& (ev.to.sessionId === sid || (ev.from.kind === "session" && ev.from.sessionId === sid)),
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

export function buildMentionCandidates(
	room: RelayRoom,
	query: string,
	bots: readonly CloudBotRecord[] = [],
): MentionCandidate[] {
	const q = query.toLowerCase();
	const botCandidates: MentionCandidate[] = [...bots]
		.filter((bot) => Boolean(bot.slug?.trim()))
		.sort((a, b) => {
			const pausedDiff = Number(isBotPaused(a)) - Number(isBotPaused(b));
			if (pausedDiff !== 0) return pausedDiff;
			return a.slug.localeCompare(b.slug);
		})
		.map((bot) => ({
			kind: "bot",
			token: bot.slug.trim(),
			label: bot.name?.trim() || bot.slug.trim(),
			detail: botPresetLabel(bot.preset),
			representative: false,
			preset: bot.preset ?? "reader",
			paused: isBotPaused(bot),
		}));

	const all: MentionCandidate[] = [
		{
			kind: "broadcast",
			token: "all",
			label: "Everyone in this room (@everyone)",
			detail: "Humans & agents only — never wakes Bots",
			representative: false,
		},
		...room.members.map((m) => ({
			token: mentionTokenOf(m),
			label: sessionLabel(m),
			detail: memberLocation(m),
			representative: m.sessionId === room.representative,
		})),
		...botCandidates,
	];
	if (!q) return all;
	// Tokens that start with the query come first, so Enter after `@ro` picks Rosa over detail matches.
	const rank = (item: MentionCandidate) => {
		if (item.token.toLowerCase().startsWith(q)) return 0;
		if (item.kind === "broadcast" && "everyone".startsWith(q)) return 0;
		return 1;
	};
	return all
		.filter(
			(item) =>
				item.token.toLowerCase().includes(q)
				|| item.label.toLowerCase().includes(q)
				|| item.detail.toLowerCase().includes(q),
		)
		.sort((a, b) => rank(a) - rank(b));
}
