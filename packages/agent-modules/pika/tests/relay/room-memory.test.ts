import { expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import memoryExtension from "../../memory/index.ts";
import { ROOM_MEMORY_TYPE, type RoomMemory } from "../../memory/rooms.ts";
import relayExtension from "../../relay/index.ts";
import { ROOMS_STATUS } from "../../relay/state.ts";
import { FakePika } from "../support/pika-server.ts";
import { recordSystem } from "../support/runtime.ts";
import { branchCustom, relaySuite, waitFor, waitOnline } from "./support/runtime.ts";

const s = relaySuite({ connect: false });

it("fetches room memory only after relay knows the session is in a chatroom, and keeps <memory> pinned", async () => {
	const pika = await new FakePika().start();
	const USER_INDEX = "# User memory\n## user\n- Shell — Uses zsh [u-1]\n";
	const ROOM_INDEX = "# Room memory: ops\n## project\n- Contract — Shared note [r-1]\n";
	const room: RoomMemory = {
		scope: { key: "room:ops", kind: "room", label: "ops" },
		index: ROOM_INDEX,
		indexBytes: Buffer.byteLength(ROOM_INDEX),
		indexLines: 3,
		limitBytes: 4096,
		limitLines: 200,
		archivalCount: 0,
		notes: [{ id: "r-1", revision: 1, category: "project", title: "Contract", hook: "Shared note" }],
	};
	pika.routes.set("GET memory", { body: { scopes: [{ key: "user", kind: "user", label: "user" }], notes: [], index: USER_INDEX, indexBytes: USER_INDEX.length, indexLines: 3 } });
	pika.routes.set("GET memory/rooms", { body: { rooms: [room] } });

	s.workspace.enable({ pika, serverUrl: s.relay.url, relay: s.relay.createBridge() });

	try {
		const systems: string[] = [];
		const h = await s.noted({
			noRelay: true,
			waitOnline: false,
			extensions: [(pi) => {
				const relay = relayExtension(pi, s.host);
				memoryExtension(pi, s.host, relay);
			}],
		});
		await waitOnline(s.relay, h.id, s.host);

		// Wait for initial room list (empty) so relay.inRoom() === false.
		await waitFor(() => s.relay.rooms.size === 0, 5_000, "initial rooms");
		h.faux.setResponses([recordSystem(systems, () => fauxAssistantMessage("before join"))]);
		await h.session.prompt("turn before joining room");
		expect(pika.requestsTo("memory/rooms")).toEqual([]);
		expect(branchCustom(h, "custom_message", ROOM_MEMORY_TYPE)).toEqual([]);

		// Join #ops -> next turn fetches GET /memory/rooms and injects hidden room memory without altering <memory>.
		await h.note("/relay join ops");
		await waitFor(() => h.notes.status(ROOMS_STATUS) === "#ops", 5_000, "joined #ops");

		h.faux.setResponses([recordSystem(systems, () => fauxAssistantMessage("after join"))]);
		await h.session.prompt("turn after joining room");
		expect(pika.requestsTo("memory/rooms")).toHaveLength(1);
		expect(pika.requestsTo("memory/rooms")[0]!.query.get("sessionId")).toBe(h.id);
		const roomMsgs = branchCustom(h, "custom_message", ROOM_MEMORY_TYPE);
		expect(roomMsgs).toHaveLength(1);
		expect((roomMsgs[0] as { content: string }).content).toContain("Contract — Shared note [r-1]");

		const memOf = (sys: string) => /<memory>\n([\s\S]*?)\n<\/memory>/.exec(sys)?.[1];
		expect(memOf(systems[0]!)).toContain("Shell — Uses zsh");
		expect(memOf(systems[1]!)).toBe(memOf(systems[0]!));
	} finally {
		await pika.stop();
	}
});
