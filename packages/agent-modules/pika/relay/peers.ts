import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord, omitUndefined } from "../util.ts";
import { cut, displayName, headerField, type OnlineSession, type PeerFrame, type PeerMember, type RelayRoom } from "./protocol.ts";
import { visibleEntries } from "./roles.ts";

export const PEERS_TYPE = "relay-peers";

export interface PeerIdentity { sessionId: string; device: string; cwd: string }
export interface PeerSummary { name?: string; title?: string }
export interface ActivePeer extends PeerIdentity, PeerSummary {}
export interface PeerDetails { device: string; cwd: string; peers: Record<string, PeerSummary> }

/** Pure path normalizer stripping trailing separators without reading process state. */
export function normalizePeerCwd(cwd: string): string {
	const trimmed = cwd.trim();
	if (!trimmed) return "";
	const withoutTrailing = trimmed.replace(/[\\/]+$/, "");
	if (!withoutTrailing) return trimmed[0] === "\\" ? "\\" : "/";
	return /^[A-Za-z]:$/.test(withoutTrailing) ? `${withoutTrailing}\\` : withoutTrailing;
}

const sameLocation = (device: unknown, cwd: unknown, self: { device: string; cwd: string }): boolean => {
	if (typeof device !== "string" || !device || device !== self.device || typeof cwd !== "string" || !cwd) return false;
	const targetCwd = normalizePeerCwd(self.cwd);
	return Boolean(targetCwd) && normalizePeerCwd(cwd) === targetCwd;
};

const peerSummary = (info: PeerSummary): PeerSummary => omitUndefined({ name: info.name || undefined, title: info.title || undefined });
const makeActivePeer = (sessionId: string, self: PeerIdentity, cwd: string, info: PeerSummary): ActivePeer => ({
	sessionId, device: self.device, cwd, ...peerSummary(info),
});

interface PeerCandidate extends PeerSummary { sessionId: string; device?: unknown; cwd?: unknown }

function collectSameCwdPeers(items: Iterable<PeerCandidate>, self: PeerIdentity): Map<string, ActivePeer> {
	const peers = new Map<string, ActivePeer>();
	const myCwd = normalizePeerCwd(self.cwd);
	if (!self.device || !myCwd) return peers;
	for (const item of items) {
		if (item.sessionId !== self.sessionId && sameLocation(item.device, item.cwd, self)) {
			peers.set(item.sessionId, makeActivePeer(item.sessionId, self, myCwd, item));
		}
	}
	return peers;
}

export function peerLabel(sessionId: string, info?: PeerSummary): string {
	const name = cut(displayName(info), 40);
	return `pi session ${headerField(sessionId)}${name ? ` ("${name}")` : ""}`;
}

export const roomsHaveCwd = (rooms: ReadonlyMap<string, RelayRoom>): boolean =>
	[...rooms.values()].some((r) => Array.isArray(r.members) && r.members.some((m) => typeof m.cwd === "string" && m.cwd.trim().length > 0));

export const sameCwdPeersFromRooms = (rooms: ReadonlyMap<string, RelayRoom>, self: PeerIdentity): Map<string, ActivePeer> =>
	collectSameCwdPeers([...rooms.values()].flatMap((r) => (Array.isArray(r.members) ? r.members : [])).filter((m) => m.online && m.state !== "offline"), self);

export const sameCwdPeersFromSessions = (sessions: readonly OnlineSession[], self: PeerIdentity): Map<string, ActivePeer> =>
	collectSameCwdPeers(sessions.map((s) => ({ ...s, sessionId: s.id })), self);

export const sameCwdPeersFromFrame = (items: readonly PeerMember[], self: PeerIdentity): Map<string, ActivePeer> =>
	collectSameCwdPeers(items, self);

export function applyPeerFrame(current: ReadonlyMap<string, ActivePeer> | undefined, frame: PeerFrame, self: PeerIdentity): Map<string, ActivePeer> {
	const next = new Map(current ?? []);
	const { peer } = frame;
	if (!peer || typeof peer.sessionId !== "string" || !peer.sessionId || peer.sessionId === self.sessionId) return next;
	if (frame.action === "left") {
		if (!peer.device || !peer.cwd || sameLocation(peer.device, peer.cwd, self)) next.delete(peer.sessionId);
		return next;
	}
	const myCwd = normalizePeerCwd(self.cwd);
	if (self.device && myCwd && sameLocation(peer.device, peer.cwd, self)) next.set(peer.sessionId, makeActivePeer(peer.sessionId, self, myCwd, peer));
	return next;
}

export function toldPeers(branch: readonly SessionEntry[], self: { device: string; cwd: string }): Map<string, PeerSummary> {
	const targetCwd = normalizePeerCwd(self.cwd);
	let latest: Map<string, PeerSummary> | undefined;
	for (const entry of visibleEntries(branch)) {
		if (entry.type !== "custom_message" || entry.customType !== PEERS_TYPE) continue;
		const { details } = entry;
		if (!isRecord(details) || details.device !== self.device || typeof details.cwd !== "string" || normalizePeerCwd(details.cwd) !== targetCwd || !isRecord(details.peers)) continue;
		const parsed = new Map<string, PeerSummary>();
		for (const [id, raw] of Object.entries(details.peers)) {
			if (!id || !isRecord(raw)) continue;
			parsed.set(id, omitUndefined({ name: typeof raw.name === "string" ? raw.name : undefined, title: typeof raw.title === "string" ? raw.title : undefined }));
		}
		latest = parsed;
	}
	return latest ?? new Map();
}

/** Hidden notice for the next user turn when same-`(device, cwd)` peers joined or left since the branch's last snapshot. */
export function peerUpdate(
	peers: ReadonlyMap<string, ActivePeer> | undefined,
	self: { device: string; cwd: string },
	branch: readonly SessionEntry[],
): { content: string; details: PeerDetails } | undefined {
	if (!peers || !self.device) return undefined;
	const myCwd = normalizePeerCwd(self.cwd);
	if (!myCwd) return undefined;
	const told = toldPeers(branch, { device: self.device, cwd: myCwd });
	const joined = [...peers.values()].filter((p) => !told.has(p.sessionId)).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
	const left = [...told.entries()].filter(([id]) => !peers.has(id)).sort(([a], [b]) => a.localeCompare(b));
	if (!joined.length && !left.length) return undefined;

	const cwdDisplay = headerField(myCwd);
	const lines: string[] = [];
	if (joined.length) {
		lines.push(`[relay] Active peer${joined.length === 1 ? "" : "s"} joined this directory (${cwdDisplay}): ${joined.map((p) => peerLabel(p.sessionId, p)).join(", ")}. Coordinate edits via relay_list/relay_send or relay_room to avoid conflicting changes.`);
	}
	if (left.length) {
		lines.push(`[relay] Peer${left.length === 1 ? "" : "s"} left this directory (${cwdDisplay}): ${left.map(([id, info]) => peerLabel(id, info)).join(", ")}.`);
	}
	const snapshot = Object.fromEntries([...peers.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, p]) => [id, peerSummary(p)]));
	return { content: lines.join("\n"), details: { device: self.device, cwd: myCwd, peers: snapshot } };
}
