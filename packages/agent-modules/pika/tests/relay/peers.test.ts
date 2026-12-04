import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { setHostConfig } from "../../../runtime-registry.ts";
import {
	applyPeerFrame,
	normalizePeerCwd,
	PEERS_TYPE,
	peerUpdate,
	sameCwdPeersFromFrame,
	sameCwdPeersFromRooms,
	sameCwdPeersFromSessions,
	toldPeers,
} from "../../relay/peers.ts";
import type { OnlineSession, RelayRoom, RoomMember } from "../../relay/protocol.ts";
import { recordSystem } from "../support/runtime.ts";
import { FakeRelay } from "./support/relay-server.ts";
import { type Harness, relayStatus, setCredentials, startSession, waitOnline, Workspace } from "./support/runtime.ts";

const ME = "019a0f3c-7d2e-7b1a-9c4f-2e8d6b5a4c3f";
const PEER_A = "019a0f3c-8e1f-7c2b-8d5e-3f9e7c6b5d4a";
const PEER_B = "019a0f3c-9f20-7d3c-9e6f-4a0f8d7c6e5b";
const DEVICE = "dev-macbook";
const CWD = "/Users/dev/repos/pika";

let entryIds = 0;
const userMsg = (text = "hi"): SessionEntry => ({
	type: "message",
	id: `p${++entryIds}`,
	parentId: null,
	timestamp: "",
	message: { role: "user", content: text, timestamp: 0 },
}) as SessionEntry;
const peerNoticeEntry = (details: unknown): SessionEntry => ({
	type: "custom_message",
	id: `p${++entryIds}`,
	parentId: null,
	timestamp: "",
	customType: PEERS_TYPE,
	content: "",
	display: false,
	details,
}) as SessionEntry;
const compaction = (firstKeptEntryId: string): SessionEntry => ({
	type: "compaction",
	id: `p${++entryIds}`,
	parentId: null,
	timestamp: "",
	summary: "summary",
	firstKeptEntryId,
	tokensBefore: 1,
}) as SessionEntry;

describe("relay same-(device, cwd) peer awareness (unit)", () => {
	it("normalizes trailing separators without conflating subdirectories", () => {
		expect(normalizePeerCwd("/repo/")).toBe("/repo");
		expect(normalizePeerCwd("/repo///")).toBe("/repo");
		expect(normalizePeerCwd("/")).toBe("/");
		expect(normalizePeerCwd("C:\\repo\\")).toBe("C:\\repo");
		expect(normalizePeerCwd("C:\\")).toBe("C:\\");
		expect(normalizePeerCwd("/repo/sub")).not.toBe(normalizePeerCwd("/repo"));
	});

	it("matches strictly online peers on the exact same (device, cwd) from rooms, sessions, and frames", () => {
		const self = { sessionId: ME, device: DEVICE, cwd: CWD };
		const members: RoomMember[] = [
			{ sessionId: ME, device: DEVICE, cwd: CWD, name: "Me", state: "idle", online: true, joinedAt: 0 },
			{ sessionId: PEER_A, device: DEVICE, cwd: `${CWD}/`, name: "Worker A", state: "busy", online: true, joinedAt: 0 },
			// Different cwd (subdirectory) -> excluded
			{ sessionId: "peer-sub", device: DEVICE, cwd: `${CWD}/apps/web`, name: "Sub", state: "idle", online: true, joinedAt: 0 },
			// Different device, same cwd -> excluded
			{ sessionId: "peer-other-dev", device: "dev-linux", cwd: CWD, name: "Other Dev", state: "idle", online: true, joinedAt: 0 },
			// Offline -> excluded
			{ sessionId: "peer-offline", device: DEVICE, cwd: CWD, name: "Offline", state: "offline", online: false, joinedAt: 0 },
		];
		const room: RelayRoom = { name: "proj-pika", createdAt: 0, updatedAt: 0, messageCount: 0, members };
		const fromRooms = sameCwdPeersFromRooms(new Map([[room.name, room]]), self);
		expect([...fromRooms.keys()]).toEqual([PEER_A]);
		expect(fromRooms.get(PEER_A)?.name).toBe("Worker A");

		const sessions: OnlineSession[] = [
			{ id: ME, device: DEVICE, host: "mac", cwd: CWD, project: "pika", state: "idle", connectedAt: 0, stateSince: 0, lastSeenAt: 0, recorded: true },
			{ id: PEER_B, device: DEVICE, host: "mac", cwd: CWD, name: "Worker B", project: "pika", state: "idle", connectedAt: 0, stateSince: 0, lastSeenAt: 0, recorded: true },
			{ id: "other-cwd", device: DEVICE, host: "mac", cwd: "/tmp/other", project: "other", state: "idle", connectedAt: 0, stateSince: 0, lastSeenAt: 0, recorded: true },
			{ id: "other-dev", device: "dev-other", host: "linux", cwd: CWD, project: "pika", state: "idle", connectedAt: 0, stateSince: 0, lastSeenAt: 0, recorded: true },
		];
		const fromSessions = sameCwdPeersFromSessions(sessions, self);
		expect([...fromSessions.keys()]).toEqual([PEER_B]);

		const fromFrame = sameCwdPeersFromFrame(
			[
				{ sessionId: PEER_A, device: DEVICE, cwd: CWD, name: "Worker A" },
				{ sessionId: "other-dev", device: "dev-2", cwd: CWD, name: "Remote" },
			],
			self,
		);
		expect([...fromFrame.keys()]).toEqual([PEER_A]);

		const added = applyPeerFrame(fromFrame, { type: "peer", action: "joined", peer: { sessionId: PEER_B, device: DEVICE, cwd: CWD, name: "Worker B" } }, self);
		expect([...added.keys()].sort()).toEqual([PEER_A, PEER_B]);

		const removed = applyPeerFrame(added, { type: "peer", action: "left", peer: { sessionId: PEER_A, device: DEVICE, cwd: CWD } }, self);
		expect([...removed.keys()]).toEqual([PEER_B]);
	});

	it("announces joins and leaves once per change, stays quiet when unchanged, and re-announces after compaction drops it", () => {
		const self = { device: DEVICE, cwd: CWD };
		// Unknown peer state emits nothing.
		expect(peerUpdate(undefined, self, [userMsg()])).toBeUndefined();
		// Empty peer set with no previously told peers emits nothing.
		expect(peerUpdate(new Map(), self, [userMsg()])).toBeUndefined();

		const onePeer = new Map([[PEER_A, { sessionId: PEER_A, device: DEVICE, cwd: CWD, name: "Refactor" }]]);
		const joined = peerUpdate(onePeer, self, [userMsg()])!;
		expect(joined.content).toContain("Active peer joined this directory");
		expect(joined.content).toContain(PEER_A);
		expect(joined.content).toContain("Refactor");
		expect(joined.details).toEqual({ device: DEVICE, cwd: CWD, peers: { [PEER_A]: { name: "Refactor" } } });

		const branchAfterJoin = [userMsg(), peerNoticeEntry(joined.details)];
		expect(peerUpdate(onePeer, self, branchAfterJoin)).toBeUndefined();

		const left = peerUpdate(new Map(), self, branchAfterJoin)!;
		expect(left.content).toContain("Peer left this directory");
		expect(left.content).toContain(PEER_A);
		expect(left.details).toEqual({ device: DEVICE, cwd: CWD, peers: {} });

		const branchAfterLeave = [...branchAfterJoin, peerNoticeEntry(left.details)];
		expect(peerUpdate(new Map(), self, branchAfterLeave)).toBeUndefined();

		// Compaction dropping earlier notices resets visible peers.
		const compacted = [...branchAfterJoin, compaction("missing"), userMsg()];
		expect(toldPeers(compacted, self).size).toBe(0);
		expect(peerUpdate(onePeer, self, compacted)?.details).toEqual(joined.details);
	});
});

describe("relay same-(device, cwd) peer awareness (AgentSession integration)", () => {
	let workspace: Workspace;
	let relay: FakeRelay;
	const open: Harness[] = [];

	beforeEach(async () => {
		workspace = await Workspace.create();
		relay = await new FakeRelay().start();
		relay.device = DEVICE;
		setCredentials(relay.url);
	});

	afterEach(async () => {
		setHostConfig(undefined);
		for (const h of open.splice(0)) await h.shutdown();
		await relay.stop();
		await workspace.cleanup();
	});

	it("attaches hidden peer join/leave notices strictly on the next user turn without mutating system prompt or waking idle agents", async () => {
		const h = await startSession({ workspace, mode: "rpc" });
		open.push(h);
		const sid = h.session.sessionId;
		await waitOnline(relay, sid);

		const systems: string[] = [];
		const recordTurn = () => recordSystem(systems, () => fauxAssistantMessage("ack"));

		// Turn 1: baseline before any peer exists.
		h.faux.appendResponses([recordTurn()]);
		await h.session.prompt("turn 1");
		expect(systems).toHaveLength(1);
		expect(
			h.session.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom_message" && entry.customType === PEERS_TYPE),
		).toHaveLength(0);

		// Peer on a different device or different cwd joins -> ignored, no wakeups.
		relay.send(sid, {
			type: "peer",
			action: "joined",
			peer: { sessionId: "remote-peer", device: "other-device", cwd: workspace.cwd, name: "Remote" },
		});
		relay.send(sid, {
			type: "peer",
			action: "joined",
			peer: { sessionId: "sub-peer", device: DEVICE, cwd: `${workspace.cwd}/sub`, name: "Subdir" },
		});

		// Peer on exact same (device, cwd) joins while idle -> ZERO unsolicited turns!
		relay.send(sid, {
			type: "peer",
			action: "joined",
			peer: { sessionId: PEER_A, device: DEVICE, cwd: workspace.cwd, name: "Companion" },
		});
		await new Promise((r) => setTimeout(r, 40));
		expect(systems).toHaveLength(1);
		expect(h.sent).toHaveLength(0);

		// Turn 2: next user turn attaches compact hidden relay-peers notice while keeping system prompt byte-identical!
		h.faux.appendResponses([recordTurn()]);
		await h.session.prompt("turn 2");
		expect(systems).toHaveLength(2);
		expect(systems[1]).toBe(systems[0]);
		const peerEntriesAfterJoin = h.session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom_message" && entry.customType === PEERS_TYPE);
		expect(peerEntriesAfterJoin).toHaveLength(1);
		const joinEntry = peerEntriesAfterJoin[0] as Extract<SessionEntry, { type: "custom_message" }>;
		expect(joinEntry.display).toBe(false);
		expect(String(joinEntry.content)).toContain(PEER_A);
		expect(String(joinEntry.content)).toContain("Companion");
		expect(String(joinEntry.content)).not.toContain("remote-peer");
		expect(String(joinEntry.content)).not.toContain("sub-peer");

		// Turn 3: peer set unchanged -> no duplicate notice, system prompt still identical.
		h.faux.appendResponses([recordTurn()]);
		await h.session.prompt("turn 3");
		expect(systems).toHaveLength(3);
		expect(systems[2]).toBe(systems[0]);
		expect(
			h.session.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "custom_message" && entry.customType === PEERS_TYPE),
		).toHaveLength(1);

		// Peer leaves while idle -> ZERO unsolicited turns; next user turn announces departure.
		relay.send(sid, {
			type: "peer",
			action: "left",
			peer: { sessionId: PEER_A, device: DEVICE, cwd: workspace.cwd },
		});
		await new Promise((r) => setTimeout(r, 40));
		expect(systems).toHaveLength(3);

		h.faux.appendResponses([recordTurn()]);
		await h.session.prompt("turn 4");
		expect(systems).toHaveLength(4);
		expect(systems[3]).toBe(systems[0]);
		const peerEntriesAfterLeave = h.session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom_message" && entry.customType === PEERS_TYPE);
		expect(peerEntriesAfterLeave).toHaveLength(2);
		const leaveEntry = peerEntriesAfterLeave[1] as Extract<SessionEntry, { type: "custom_message" }>;
		expect(leaveEntry.display).toBe(false);
		expect(String(leaveEntry.content)).toContain("Peer left this directory");
		expect(String(leaveEntry.content)).toContain(PEER_A);
	});

	it("discovers same-(device, cwd) peers from #proj-* room snapshots with cwd on members", async () => {
		relay.includeMemberCwd = true;
		const h1 = await startSession({ workspace, mode: "rpc" });
		const h2 = await startSession({ workspace, mode: "rpc" });
		open.push(h1, h2);
		const sid1 = h1.session.sessionId;
		const sid2 = h2.session.sessionId;
		await waitOnline(relay, sid1);
		await waitOnline(relay, sid2);

		relay.addRoom("proj-pika", [sid1, sid2]);
		// Trigger room refresh via a `room` frame from server.
		relay.send(sid1, { type: "room", room: "proj-pika", at: Date.now() });
		await new Promise((r) => setTimeout(r, 50));

		h1.faux.appendResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("after leave")]);
		await h1.session.prompt("check room peers");

		const peerEntries = h1.session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom_message" && entry.customType === PEERS_TYPE);
		expect(peerEntries).toHaveLength(1);
		expect(String((peerEntries[0] as Extract<SessionEntry, { type: "custom_message" }>).content)).toContain(sid2);

		// When peer 2 shuts down and #proj-pika is removed/emptied, next user turn announces departure.
		await h2.shutdown();
		relay.rooms.delete("proj-pika");
		relay.send(sid1, { type: "room", room: "proj-pika", at: Date.now() });
		await new Promise((r) => setTimeout(r, 50));

		await h1.session.prompt("check after peer leaves");
		const afterLeave = h1.session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom_message" && entry.customType === PEERS_TYPE);
		expect(afterLeave).toHaveLength(2);
		expect(String((afterLeave[1] as Extract<SessionEntry, { type: "custom_message" }>).content)).toContain("Peer left this directory");
		expect(String((afterLeave[1] as Extract<SessionEntry, { type: "custom_message" }>).content)).toContain(sid2);
	});

	it("blocks relay connection and peer notices in Conversation mode", async () => {
		setHostConfig({
			url: relay.url,
			token: "relay-test-token",
			sessionKind: "conversation",
			conversationTools: { browser: false, mcp: false, memory: true, web: false },
		});
		const h = await startSession({ workspace, mode: "rpc" });
		open.push(h);
		await new Promise((r) => setTimeout(r, 40));
		expect(relay.online(h.session.sessionId)).toBeUndefined();
		expect(relayStatus(h.session.sessionId)).toMatch(/conversations do not connect to relay/i);
		expect(h.session.getActiveToolNames()).not.toContain("relay_send");
	});
});
