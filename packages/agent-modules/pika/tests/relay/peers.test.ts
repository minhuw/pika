import { describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { setHostConfig } from "../../../runtime-registry.ts";
import { applyPeerFrame, normalizePeerCwd, PEERS_TYPE, peerUpdate, sameCwdPeersFromFrame, sameCwdPeersFromRooms, sameCwdPeersFromSessions, toldPeers } from "../../relay/peers.ts";
import type { OnlineSession, RelayRoom, RoomMember } from "../../relay/protocol.ts";
import { appendReplies, branchCustom, fakeEntries, recordSystem, relayStatus, relaySuite, sleep, type Harness } from "./support/runtime.ts";

const [ME, PEER_A, PEER_B, DEVICE, CWD] = ["019a0f3c-7d2e-7b1a-9c4f-2e8d6b5a4c3f", "019a0f3c-8e1f-7c2b-8d5e-3f9e7c6b5d4a", "019a0f3c-9f20-7d3c-9e6f-4a0f8d7c6e5b", "dev-macbook", "/Users/dev/repos/pika"];
const mkMember = (sessionId: string, name: string, o: Partial<RoomMember> = {}): RoomMember => ({ sessionId, device: DEVICE, cwd: CWD, name, state: "idle", online: true, joinedAt: 0, ...o });
const mkSess = (id: string, o: Partial<OnlineSession> = {}): OnlineSession => ({ id, device: DEVICE, host: "mac", cwd: CWD, project: "pika", state: "idle", connectedAt: 0, stateSince: 0, lastSeenAt: 0, recorded: true, ...o });
const peerEntries = (h: Harness) => branchCustom(h, "custom_message", PEERS_TYPE) as Extract<SessionEntry, { type: "custom_message" }>[];

describe("relay same-(device, cwd) peer awareness (unit)", () => {
	it("normalizes trailing separators without conflating subdirectories", () => {
		for (const [i, e] of [["/repo/", "/repo"], ["/repo///", "/repo"], ["/", "/"], ["C:\\repo\\", "C:\\repo"], ["C:\\", "C:\\"]] as const) expect(normalizePeerCwd(i)).toBe(e);
		expect(normalizePeerCwd("/repo/sub")).not.toBe(normalizePeerCwd("/repo"));
	});

	it("matches strictly online peers on the exact same (device, cwd) from rooms, sessions, and frames", () => {
		const self = { sessionId: ME, device: DEVICE, cwd: CWD };
		const room: RelayRoom = { name: "proj-pika", createdAt: 0, updatedAt: 0, messageCount: 0, members: [mkMember(ME, "Me"), mkMember(PEER_A, "Worker A", { cwd: `${CWD}/`, state: "busy" }), mkMember("peer-sub", "Sub", { cwd: `${CWD}/apps/web` }), mkMember("peer-other-dev", "Other Dev", { device: "dev-linux" }), mkMember("peer-offline", "Offline", { state: "offline", online: false })] };
		const fromRooms = sameCwdPeersFromRooms(new Map([[room.name, room]]), self);
		const fromSessions = sameCwdPeersFromSessions([mkSess(ME), mkSess(PEER_B, { name: "Worker B" }), mkSess("other-cwd", { cwd: "/tmp/other", project: "other" }), mkSess("other-dev", { device: "dev-other", host: "linux" })], self);
		const fromFrame = sameCwdPeersFromFrame([{ sessionId: PEER_A, device: DEVICE, cwd: CWD, name: "Worker A" }, { sessionId: "other-dev", device: "dev-2", cwd: CWD, name: "Remote" }], self);
		const added = applyPeerFrame(fromFrame, { type: "peer", action: "joined", peer: { sessionId: PEER_B, device: DEVICE, cwd: CWD, name: "Worker B" } }, self);
		const removed = applyPeerFrame(added, { type: "peer", action: "left", peer: { sessionId: PEER_A, device: DEVICE, cwd: CWD } }, self);
		expect([[...fromRooms.keys()], fromRooms.get(PEER_A)?.name, [...fromSessions.keys()], [...fromFrame.keys()], [...added.keys()].sort(), [...removed.keys()]])
			.toEqual([[PEER_A], "Worker A", [PEER_B], [PEER_A], [PEER_A, PEER_B], [PEER_B]]);
	});

	it("announces joins and leaves once per change, stays quiet when unchanged, and re-announces after compaction drops it", () => {
		const self = { device: DEVICE, cwd: CWD };
		expect([peerUpdate(undefined, self, [fakeEntries.user()]), peerUpdate(new Map(), self, [fakeEntries.user()])]).toEqual([undefined, undefined]);
		const onePeer = new Map([[PEER_A, { sessionId: PEER_A, device: DEVICE, cwd: CWD, name: "Refactor" }]]);
		const joined = peerUpdate(onePeer, self, [fakeEntries.user()])!;
		for (const part of ["Active peer joined this directory", PEER_A, "Refactor"]) expect(joined.content).toContain(part);
		expect(joined.details).toEqual({ device: DEVICE, cwd: CWD, peers: { [PEER_A]: { name: "Refactor" } } });
		const afterJoin = [fakeEntries.user(), fakeEntries.customMsg(PEERS_TYPE, joined.details)];
		expect(peerUpdate(onePeer, self, afterJoin)).toBeUndefined();
		const left = peerUpdate(new Map(), self, afterJoin)!;
		for (const part of ["Peer left this directory", PEER_A]) expect(left.content).toContain(part);
		const compacted = [...afterJoin, fakeEntries.compaction("missing"), fakeEntries.user()];
		expect([left.details, peerUpdate(new Map(), self, [...afterJoin, fakeEntries.customMsg(PEERS_TYPE, left.details)]), toldPeers(compacted, self).size, peerUpdate(onePeer, self, compacted)?.details])
			.toEqual([{ device: DEVICE, cwd: CWD, peers: {} }, undefined, 0, joined.details]);
	});
});

describe("relay same-(device, cwd) peer awareness (AgentSession integration)", () => {
	const s = relaySuite({ beforeEach: (e) => { e.relay.device = DEVICE; }, afterCleanup: () => { setHostConfig(undefined); } });

	it("attaches hidden peer join/leave notices strictly on the next user turn without mutating system prompt or waking idle agents", async () => {
		const h = await s.online({ mode: "rpc" });
		const systems: string[] = [];
		const turn = async (text: string) => { appendReplies(h, recordSystem(systems, () => fauxAssistantMessage("ack"))); await h.ask(text); };
		await turn("turn 1");
		expect([systems.length, peerEntries(h).length]).toEqual([1, 0]);
		for (const peer of [{ sessionId: "remote-peer", device: "other-device", cwd: s.workspace.cwd, name: "Remote" }, { sessionId: "sub-peer", device: DEVICE, cwd: `${s.workspace.cwd}/sub`, name: "Subdir" }, { sessionId: PEER_A, device: DEVICE, cwd: s.workspace.cwd, name: "Companion" }]) {
			s.relay.send(h.id, { type: "peer", action: "joined", peer });
		}
		await sleep(40);
		expect([systems.length, h.sent.length]).toEqual([1, 0]);
		await turn("turn 2");
		const afterJoin = peerEntries(h);
		const joinText = String(afterJoin[0]!.content);
		expect([systems.length, systems[1], afterJoin.length, afterJoin[0]!.display, joinText.includes(PEER_A), joinText.includes("Companion"), joinText.includes("remote-peer"), joinText.includes("sub-peer")])
			.toEqual([2, systems[0], 1, false, true, true, false, false]);
		await turn("turn 3");
		expect([systems.length, systems[2], peerEntries(h).length]).toEqual([3, systems[0], 1]);
		s.relay.send(h.id, { type: "peer", action: "left", peer: { sessionId: PEER_A, device: DEVICE, cwd: s.workspace.cwd } });
		await sleep(40);
		expect(systems).toHaveLength(3);
		await turn("turn 4");
		const afterLeave = peerEntries(h);
		expect([systems.length, systems[3], afterLeave.length, afterLeave[1]!.display, String(afterLeave[1]!.content), String(afterLeave[1]!.content)])
			.toEqual([4, systems[0], 2, false, expect.stringContaining("Peer left this directory"), expect.stringContaining(PEER_A)]);
	});

	it("discovers same-(device, cwd) peers from #proj-* room snapshots with cwd on members", async () => {
		s.relay.includeMemberCwd = true;
		const [h1, h2] = [await s.online({ mode: "rpc" }), await s.online({ mode: "rpc" })];
		s.relay.addRoom("proj-pika", [h1.id, h2.id]);
		s.relay.send(h1.id, { type: "room", room: "proj-pika", at: Date.now() });
		await sleep(50);
		appendReplies(h1, "ok", "after leave");
		await h1.ask("check room peers");
		expect([peerEntries(h1).length, String(peerEntries(h1)[0]!.content)]).toEqual([1, expect.stringContaining(h2.id)]);
		await h2.shutdown();
		s.relay.rooms.delete("proj-pika");
		s.relay.send(h1.id, { type: "room", room: "proj-pika", at: Date.now() });
		await sleep(50);
		await h1.ask("check after peer leaves");
		const afterLeave = peerEntries(h1);
		expect([afterLeave.length, String(afterLeave[1]!.content), String(afterLeave[1]!.content)]).toEqual([2, expect.stringContaining("Peer left this directory"), expect.stringContaining(h2.id)]);
	});

	it("blocks relay connection and peer notices in Conversation mode", async () => {
		setHostConfig({ url: s.relay.url, token: "relay-test-token", sessionKind: "conversation", conversationTools: { browser: false, mcp: false, memory: true, web: false } });
		const h = await s.open({ mode: "rpc" });
		await sleep(40);
		expect([s.relay.online(h.id), relayStatus(h.id), h.session.getActiveToolNames().includes("relay_send")]).toEqual([undefined, expect.stringMatching(/conversations do not connect to relay/i), false]);
	});
});
