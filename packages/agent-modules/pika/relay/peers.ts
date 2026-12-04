import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cut, headerField, type OnlineSession, type PeerFrame, type PeerMember, type RelayRoom } from "./protocol.ts";
import { visibleEntries } from "./roles.ts";

/**
 * Same-directory peer awareness for coding Agents (RFC-008 §4.2):
 * tracks active Relay peers running on the exact same `(device, cwd)` and emits a compact,
 * prompt-cache-safe hidden custom message on the next user turn when peers join or leave.
 * Never mutates `systemPromptOptions.sections` and never triggers unsolicited turns.
 */
export const PEERS_TYPE = "relay-peers";

export interface PeerIdentity {
	sessionId: string;
	device: string;
	cwd: string;
}

export interface ActivePeer {
	sessionId: string;
	device: string;
	cwd: string;
	name?: string;
	title?: string;
}

export interface PeerSummary {
	name?: string;
	title?: string;
}

export interface PeerDetails {
	device: string;
	cwd: string;
	peers: Record<string, PeerSummary>;
}

/** Pure path normalizer stripping trailing separators without reading process state. */
export function normalizePeerCwd(cwd: string): string {
	const trimmed = cwd.trim();
	if (!trimmed) return "";
	const withoutTrailing = trimmed.replace(/[\\/]+$/, "");
	if (!withoutTrailing) return trimmed[0] === "\\" ? "\\" : "/";
	if (/^[A-Za-z]:$/.test(withoutTrailing)) return `${withoutTrailing}\\`;
	return withoutTrailing;
}

function sameLocation(device: unknown, cwd: unknown, self: { device: string; cwd: string }): boolean {
	if (typeof device !== "string" || !device || device !== self.device) return false;
	if (typeof cwd !== "string" || !cwd) return false;
	const targetCwd = normalizePeerCwd(self.cwd);
	return Boolean(targetCwd) && normalizePeerCwd(cwd) === targetCwd;
}

export function peerLabel(sessionId: string, info?: PeerSummary): string {
	const name = cut(headerField(info?.name) || headerField(info?.title), 40);
	return `pi session ${headerField(sessionId)}${name ? ` ("${name}")` : ""}`;
}

export function roomsHaveCwd(rooms: ReadonlyMap<string, RelayRoom>): boolean {
	for (const room of rooms.values()) {
		if (!Array.isArray(room.members)) continue;
		for (const member of room.members) {
			if (typeof member.cwd === "string" && member.cwd.trim().length > 0) return true;
		}
	}
	return false;
}

export function sameCwdPeersFromRooms(
	rooms: ReadonlyMap<string, RelayRoom>,
	self: PeerIdentity,
): Map<string, ActivePeer> {
	const peers = new Map<string, ActivePeer>();
	const myCwd = normalizePeerCwd(self.cwd);
	if (!self.device || !myCwd) return peers;
	for (const room of rooms.values()) {
		if (!Array.isArray(room.members)) continue;
		for (const member of room.members) {
			if (!member.online || member.state === "offline") continue;
			if (member.sessionId === self.sessionId) continue;
			if (!sameLocation(member.device, member.cwd, self)) continue;
			peers.set(member.sessionId, {
				sessionId: member.sessionId,
				device: self.device,
				cwd: myCwd,
				...(member.name ? { name: member.name } : {}),
				...(member.title ? { title: member.title } : {}),
			});
		}
	}
	return peers;
}

export function sameCwdPeersFromSessions(
	sessions: readonly OnlineSession[],
	self: PeerIdentity,
): Map<string, ActivePeer> {
	const peers = new Map<string, ActivePeer>();
	const myCwd = normalizePeerCwd(self.cwd);
	if (!self.device || !myCwd) return peers;
	for (const session of sessions) {
		if (session.id === self.sessionId) continue;
		if (!sameLocation(session.device, session.cwd, self)) continue;
		peers.set(session.id, {
			sessionId: session.id,
			device: self.device,
			cwd: myCwd,
			...(session.name ? { name: session.name } : {}),
			...(session.title ? { title: session.title } : {}),
		});
	}
	return peers;
}

export function sameCwdPeersFromFrame(
	items: readonly PeerMember[],
	self: PeerIdentity,
): Map<string, ActivePeer> {
	const peers = new Map<string, ActivePeer>();
	const myCwd = normalizePeerCwd(self.cwd);
	if (!self.device || !myCwd) return peers;
	for (const item of items) {
		if (item.sessionId === self.sessionId) continue;
		if (!sameLocation(item.device, item.cwd, self)) continue;
		peers.set(item.sessionId, {
			sessionId: item.sessionId,
			device: self.device,
			cwd: myCwd,
			...(item.name ? { name: item.name } : {}),
			...(item.title ? { title: item.title } : {}),
		});
	}
	return peers;
}

export function applyPeerFrame(
	current: ReadonlyMap<string, ActivePeer> | undefined,
	frame: PeerFrame,
	self: PeerIdentity,
): Map<string, ActivePeer> {
	const next = new Map(current ?? []);
	const myCwd = normalizePeerCwd(self.cwd);
	const peer = frame.peer;
	if (!peer || typeof peer.sessionId !== "string" || !peer.sessionId || peer.sessionId === self.sessionId) {
		return next;
	}
	if (frame.action === "left") {
		if (!peer.device || !peer.cwd || sameLocation(peer.device, peer.cwd, self)) {
			next.delete(peer.sessionId);
		}
		return next;
	}
	if (!self.device || !myCwd || !sameLocation(peer.device, peer.cwd, self)) {
		return next;
	}
	next.set(peer.sessionId, {
		sessionId: peer.sessionId,
		device: self.device,
		cwd: myCwd,
		...(peer.name ? { name: peer.name } : {}),
		...(peer.title ? { title: peer.title } : {}),
	});
	return next;
}

/** The same-`(device, cwd)` peer set the model last saw on this branch (empty if none visible). */
export function toldPeers(
	branch: readonly SessionEntry[],
	self: { device: string; cwd: string },
): Map<string, PeerSummary> {
	const targetCwd = normalizePeerCwd(self.cwd);
	let latest: Map<string, PeerSummary> | undefined;
	for (const entry of visibleEntries(branch)) {
		if (entry.type !== "custom_message" || entry.customType !== PEERS_TYPE) continue;
		const details = entry.details as Partial<PeerDetails> | undefined;
		if (!details || typeof details !== "object") continue;
		if (details.device !== self.device || typeof details.cwd !== "string" || normalizePeerCwd(details.cwd) !== targetCwd) continue;
		if (!details.peers || typeof details.peers !== "object" || Array.isArray(details.peers)) continue;
		const parsed = new Map<string, PeerSummary>();
		for (const [id, raw] of Object.entries(details.peers)) {
			if (!id || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			const summary = raw as { name?: unknown; title?: unknown };
			parsed.set(id, {
				...(typeof summary.name === "string" ? { name: summary.name } : {}),
				...(typeof summary.title === "string" ? { title: summary.title } : {}),
			});
		}
		latest = parsed;
	}
	return latest ?? new Map();
}

/**
 * Computes the hidden custom notice for the next user turn when active same-`(device, cwd)`
 * peers joined or left since what the model can currently see on the branch.
 */
export function peerUpdate(
	peers: ReadonlyMap<string, ActivePeer> | undefined,
	self: { device: string; cwd: string },
	branch: readonly SessionEntry[],
): { content: string; details: PeerDetails } | undefined {
	if (!peers || !self.device) return undefined;
	const myCwd = normalizePeerCwd(self.cwd);
	if (!myCwd) return undefined;
	const told = toldPeers(branch, { device: self.device, cwd: myCwd });
	const joined: ActivePeer[] = [];
	const left: Array<[string, PeerSummary]> = [];

	for (const [id, peer] of peers) {
		if (!told.has(id)) joined.push(peer);
	}
	for (const [id, prev] of told) {
		if (!peers.has(id)) left.push([id, prev]);
	}
	if (!joined.length && !left.length) return undefined;

	joined.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
	left.sort(([a], [b]) => a.localeCompare(b));

	const cwdDisplay = headerField(myCwd);
	const lines: string[] = [];
	if (joined.length) {
		const who = joined.map((peer) => peerLabel(peer.sessionId, peer)).join(", ");
		lines.push(
			`[relay] Active peer${joined.length === 1 ? "" : "s"} joined this directory (${cwdDisplay}): ${who}. Coordinate edits via relay_list/relay_send or relay_room to avoid conflicting changes.`,
		);
	}
	if (left.length) {
		const who = left.map(([id, info]) => peerLabel(id, info)).join(", ");
		lines.push(
			`[relay] Peer${left.length === 1 ? "" : "s"} left this directory (${cwdDisplay}): ${who}.`,
		);
	}

	const snapshot: Record<string, PeerSummary> = {};
	for (const [id, peer] of [...peers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		snapshot[id] = {
			...(peer.name ? { name: peer.name } : {}),
			...(peer.title ? { title: peer.title } : {}),
		};
	}

	return {
		content: lines.join("\n"),
		details: {
			device: self.device,
			cwd: myCwd,
			peers: snapshot,
		},
	};
}
