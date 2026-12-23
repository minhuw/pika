import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../util.ts";
import { cut, displayName, headerField, type RelayRoom, sessionLabel } from "./protocol.ts";

export const ROLE_TYPE = "relay-role";

export type RoomRole = { role: "representative" } | { role: "member"; representative: string } | { role: "none" };
export interface RoleDetails { rooms: Record<string, RoomRole>; handle?: string }

const room = (name: string) => `#${headerField(name)}`;

const handleText = (handle: string) =>
	`You are ${handle} in your user's chatrooms: your user and the other sessions call you that, and @${handle} wakes you. `
	+ "Call other members by their names, as in @<name>, not by session id. @<project> reaches only the newest member of that project.";

export const representativeText = (name: string) =>
	`You represent your user in ${room(name)}: its members report to you and do not talk to them. Pass their results, questions, and decisions on to your user, merged and without repeats, and send your user's answers back to the members concerned.`;

export const memberText = (name: string, label: string) =>
	`Your user does not read this session; ${label} represents them in ${room(name)}. Post what they need to know or decide in ${room(name)}, mentioning it, and end your turns with a one-line status. If your user writes here directly, answer them.`;

export const endedText = (name: string, was: RoomRole["role"]) =>
	was === "representative"
		? `You no longer represent your user in ${room(name)}.`
		: `You no longer report to a representative in ${room(name)}: your user reads this session again.`;

const representativeOf = (relayRoom: RelayRoom) => relayRoom.members.find((m) => m.sessionId === relayRoom.representative);

function representativeName(relayRoom: RelayRoom): string {
	const member = representativeOf(relayRoom);
	return headerField(member?.handle) || cut(displayName(member), 32) || headerField(relayRoom.representative);
}

export const representativeLabel = (relayRoom: RelayRoom): string => {
	const member = representativeOf(relayRoom);
	return sessionLabel({ sessionId: relayRoom.representative ?? "", handle: member?.handle }, cut(displayName(member), 40));
};

/** Branch entries visible to the model after accounting for the latest compaction boundary. */
export function visibleEntries(branch: readonly SessionEntry[]): readonly SessionEntry[] {
	const at = branch.findLastIndex((entry) => entry.type === "compaction");
	if (at < 0) return branch;
	const compaction = branch[at] as Extract<SessionEntry, { type: "compaction" }>;
	const first = branch.findIndex((entry, index) => index < at && entry.id === compaction.firstKeptEntryId);
	return [...(first >= 0 ? branch.slice(first, at) : []), ...branch.slice(at + 1)];
}

const isRole = (value: unknown): value is RoomRole =>
	isRecord(value) && (value.role === "member" ? typeof value.representative === "string" : value.role === "representative" || value.role === "none");

const visibleDetails = (branch: readonly SessionEntry[]): (Partial<RoleDetails> | undefined)[] =>
	visibleEntries(branch).flatMap((entry) =>
		entry.type === "custom_message" && entry.customType === ROLE_TYPE
			? [entry.details as Partial<RoleDetails> | undefined]
			: [],
	);

export function toldRoles(branch: readonly SessionEntry[]): Map<string, RoomRole> {
	const told = new Map<string, RoomRole>();
	for (const details of visibleDetails(branch)) {
		const rooms = isRecord(details) ? details.rooms : undefined;
		if (!isRecord(rooms)) continue;
		for (const [name, role] of Object.entries(rooms)) if (isRole(role)) told.set(name, role);
	}
	return told;
}

const sameRole = (a: RoomRole | undefined, b: RoomRole) =>
	a?.role === b.role && (a.role !== "member" || a.representative === (b as Extract<RoomRole, { role: "member" }>).representative);

export function roleUpdate(
	rooms: ReadonlyMap<string, RelayRoom> | undefined,
	sessionId: string,
	branch: readonly SessionEntry[],
	handle?: string,
): { content: string; details: RoleDetails } | undefined {
	if (!rooms) return undefined;
	const roles = new Map<string, RoomRole>();
	for (const relayRoom of rooms.values()) {
		const { representative } = relayRoom;
		if (typeof representative === "string" && representative) {
			roles.set(relayRoom.name, representative === sessionId ? { role: "representative" } : { role: "member", representative });
		}
	}
	const told = toldRoles(branch);
	const details: RoleDetails = { rooms: {} };
	const paragraphs: string[] = [];
	if (handle && rooms.size && !visibleDetails(branch).some((entry) => entry?.handle === handle)) {
		details.handle = handle;
		paragraphs.push(handleText(handle));
	}
	for (const [name, role] of roles) {
		if (sameRole(told.get(name), role)) continue;
		details.rooms[name] = role;
		paragraphs.push(role.role === "representative" ? representativeText(name) : memberText(name, representativeLabel(rooms.get(name)!)));
	}
	for (const [name, role] of told) {
		if (role.role === "none" || roles.has(name)) continue;
		details.rooms[name] = { role: "none" };
		paragraphs.push(endedText(name, role.role));
	}
	return paragraphs.length ? { content: paragraphs.join("\n\n"), details } : undefined;
}

export function roleStatus(rooms: ReadonlyMap<string, RelayRoom> | undefined, sessionId: string | undefined): string | undefined {
	if (!rooms || !sessionId) return undefined;
	const mine: string[] = [];
	const others: string[] = [];
	for (const relayRoom of rooms.values()) {
		if (!relayRoom.representative) continue;
		if (relayRoom.representative === sessionId) mine.push(room(relayRoom.name));
		else others.push(`→ rep ${representativeName(relayRoom)} ${room(relayRoom.name)}`);
	}
	return [...(mine.length ? [`📣 rep ${mine.join(" ")}`] : []), ...others].join(" · ") || undefined;
}
