import { expect, it } from "vitest";
import { timing } from "../../memory/client.ts";
import { dreamTools } from "../../memory/dream/tools.ts";
import type { DreamRun } from "../../memory/dream/run.ts";
import { ROOM_MEMORY_TYPE, type RoomMemory, roomMemoryUpdate } from "../../memory/rooms.ts";
import { fakeEntries } from "../relay/support/runtime.ts";
import { expectErr, expectHas, memorySection, memorySuite, note, PROJECT_SCOPE, USER_SCOPE, Workspace } from "./support/runtime.ts";

const ROOM_SCOPE = { key: "room:ops", kind: "room" as const, label: "ops" };
const ROOM_INDEX = "# Room memory: ops\n## project\n- Contract — Use handle and toHandle [n-1]\n";
const USER_INDEX = "# User memory\n## user\n- Shell — Uses zsh [u-1]\n";

const roomView = (overrides: Partial<RoomMemory> = {}): RoomMemory => ({
	scope: ROOM_SCOPE,
	index: ROOM_INDEX,
	indexBytes: Buffer.byteLength(ROOM_INDEX),
	indexLines: 3,
	limitBytes: 4096,
	limitLines: 200,
	archivalCount: 0,
	notes: [{ id: "n-1", revision: 1, category: "project", title: "Contract", hook: "Use handle and toHandle" }],
	...overrides,
});

it("roomMemoryUpdate injects full index once, then only deltas from other members, skipping own tool writes, and re-injects after compaction", () => {
	const r1 = roomView();
	const first = roomMemoryUpdate([r1], [fakeEntries.user()])!;
	expect(first.details).toEqual({ full: { ops: { "n-1": 1 } }, changed: {} });
	expectHas(first.content, ["Room memory:", "Room #ops: its index is limited to 4096 bytes and 200 lines", "<room-memory>", "Contract — Use handle and toHandle [n-1]"]);

	// Nothing changed -> undefined.
	const branch = [fakeEntries.user(), fakeEntries.customMsg(ROOM_MEMORY_TYPE, first.details)];
	expect(roomMemoryUpdate([r1], branch)).toBeUndefined();

	// This session's own memory_save toolResult updates toldNotes so the server echo produces no redundant delta.
	const ownNote = note({ id: "n-2", scope: ROOM_SCOPE, revision: 1, title: "Owner", hook: "Milo owns backend" });
	const ownSaveEntry = {
		type: "message",
		id: "own-save",
		parentId: null,
		timestamp: "",
		message: {
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "memory_save",
			content: [{ type: "text", text: "Created" }],
			isError: false,
			details: { note: ownNote },
			timestamp: 0,
		},
	} as unknown as ReturnType<typeof fakeEntries.user>;
	const rWithOwn = roomView({
		notes: [
			{ id: "n-1", revision: 1, category: "project", title: "Contract", hook: "Use handle and toHandle" },
			{ id: "n-2", revision: 1, category: "project", title: "Owner", hook: "Milo owns backend" },
		],
	});
	expect(roomMemoryUpdate([rWithOwn], [...branch, ownSaveEntry])).toBeUndefined();

	// Another member updates n-1 to rev 2 and forgets n-2 -> compact delta only (no full GUIDANCE repeat).
	const rChanged = roomView({
		notes: [{ id: "n-1", revision: 2, category: "project", title: "Contract v2", hook: "Also add ambiguous" }],
	});
	const delta = roomMemoryUpdate([rChanged], [...branch, ownSaveEntry])!;
	expect(delta.details).toEqual({ full: {}, changed: { ops: { "n-1": 2 } } });
	expectHas(delta.content, ["The memory of room #ops changed since you last saw it.", "Added or updated:", "- Contract v2 — Also add ambiguous [n-1]", "No longer in its index (forgotten or archived): [n-2]."], ["Room memory: notes that the members"]);

	// After compaction drops the full message -> full index + guidance injected again.
	const compacted = [...branch, fakeEntries.compaction("elsewhere"), fakeEntries.user()];
	const afterCompact = roomMemoryUpdate([rChanged], compacted)!;
	expect(afterCompact.details).toEqual({ full: { ops: { "n-1": 2 } }, changed: {} });
	expectHas(afterCompact.content, ["Room memory:", "Room #ops:"]);
});

const env = memorySuite({
	memory: { body: { scopes: [USER_SCOPE, PROJECT_SCOPE], notes: [], index: USER_INDEX, indexBytes: USER_INDEX.length, indexLines: 3 } },
});

it("injects hidden pika-room-memory messages while keeping the pinned <memory> system prompt byte-identical", async () => {
	let currentRooms: RoomMemory[] = [roomView()];
	env.pika.routes.set("GET memory/rooms", () => ({ body: { rooms: currentRooms } }));
	const h = await env.start({ mode: "tui", relay: { inRoom: () => true } });

	const sys1 = await h.run("first turn");
	const msgs = () => h.session.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === ROOM_MEMORY_TYPE);
	expect(msgs()).toHaveLength(1);
	expect((msgs()[0] as { display?: boolean }).display).toBe(false);
	expect(memorySection(sys1)).toContain("Shell — Uses zsh");
	expect(memorySection(sys1)).not.toContain("Contract");

	// Second turn with no room changes -> no second room-memory message, system prompt byte-identical.
	const sys2 = await h.run("second turn");
	expect(msgs()).toHaveLength(1);
	expect(memorySection(sys2)).toBe(memorySection(sys1));

	// Third turn with an external room update -> delta injected, <memory> still byte-identical!
	currentRooms = [roomView({ notes: [{ id: "n-1", revision: 2, category: "project", title: "Contract v2", hook: "Updated" }] })];
	const sys3 = await h.run("third turn");
	expect(msgs()).toHaveLength(2);
	expect((msgs()[1] as { content: string }).content).toContain("Contract v2 — Updated [n-1]");
	expect(memorySection(sys3)).toBe(memorySection(sys1));
});

it("skips GET memory/rooms when relay knows the session is in no room, and stops asking after NoAnswer while inRoom is undefined", async () => {
	env.pika.routes.set("GET memory/rooms", { body: { rooms: [roomView()] } });
	const noRoom = await env.start({ mode: "tui", relay: { inRoom: () => false } });
	await noRoom.run("turn 1");
	expect(env.pika.requestsTo("memory/rooms")).toEqual([]);

	// While relay.inRoom() is undefined and server times out (NoAnswer), stop asking on subsequent turns.
	timing.indexTimeoutMs = 150;
	env.pika.routes.set("GET memory/rooms", { delayMs: 2_000, body: { rooms: [] } });
	const unknown = await env.start({ mode: "tui", relay: { inRoom: () => undefined } });
	await unknown.run("turn 1");
	expect(env.pika.requestsTo("memory/rooms")).toHaveLength(1);
	await unknown.run("turn 2");
	expect(env.pika.requestsTo("memory/rooms")).toHaveLength(1);
});

it("supports memory_save, memory_read, and memory_forget for scope: room, rejects room on non-room scope, and explains wrong-room 404 and room memory_full", async () => {
	const bare = await Workspace.create({ git: false });
	try {
		bare.enable({ pika: env.pika });
		const h = await env.start({ workspace: bare, mode: "print" });

		// Reject `room` with non-room scope before hitting server.
		await expectErr(
			env.call("memory_save", { expectedRevision: 0, scope: "user", room: "ops", category: "user", title: "T", hook: "H", body: "B" }, h),
			'`room` names a chatroom, so it goes only with scope "room", not scope "user". Nothing was saved. Use scope "room" for a note of room #ops, or leave `room` out.',
		);
		expect(env.pika.requestsTo("memory/notes")).toEqual([]);

		// Room save succeeds even outside a git repository!
		const saved = note({ id: "rm-1", scope: ROOM_SCOPE, title: "Ownership", hook: "Who owns backend", body: "Milo owns backend." });
		env.pika.routes.set("POST memory/notes", {
			body: { note: saved, index: ROOM_INDEX, indexBytes: ROOM_INDEX.length, indexLines: 3, scopeIndexBytes: ROOM_INDEX.length, scopeIndexLines: 3 },
		});
		const created = await env.call("memory_save", {
			expectedRevision: 0, scope: "room", room: "#ops", category: "project", title: "Ownership", hook: "Who owns backend", body: "Milo owns backend.",
		}, h);
		expect(created.isError).toBe(false);
		expectHas(created.text, ["Created note rm-1 (now revision 1) in room #ops:", "The room's other members see this change at their next run.", "room #ops index:", "of 4096 bytes"]);
		expect(env.pika.requestsTo("memory/notes")[0]!.body).toEqual({
			expectedRevision: 0,
			scope: "room",
			room: "ops",
			scopeKey: "room:ops",
			sessionId: h.session.sessionId,
			category: "project",
			title: "Ownership",
			hook: "Who owns backend",
			body: "Milo owns backend.",
		});

		// Room memory_full (422) uses scope.label and 4096 bytes.
		env.pika.routes.set("POST memory/notes", {
			status: 422,
			body: { error: "memory_full", details: { budget: "per_scope", indexBytes: 4200, indexLines: 50, limitBytes: 4096, limitLines: 200, scope: ROOM_SCOPE } },
		});
		await expectErr(
			env.call("memory_save", { expectedRevision: 0, scope: "room", category: "project", title: "Big", hook: "H", body: "B" }, h),
			/with this note room #ops's memory index alone would be 4200 bytes and 50 lines, over its independent limit of 4096 bytes and 200 lines/,
		);

		// 404 when updating a room note with the wrong room explains which room it belongs to.
		env.pika.routes.set("POST memory/notes", { status: 404, body: { error: "not_found" } });
		env.pika.routes.set("GET memory", { body: { scopes: [USER_SCOPE, ROOM_SCOPE], notes: [saved], index: "" } });
		await expectErr(
			env.call("memory_save", { id: saved.id, expectedRevision: 1, scope: "room", room: "other", category: "project", title: "T", hook: "H", body: "B" }, h),
			`note ${saved.id} is in room #ops, not room #other; a note never changes scope. Save it again with scope "room" and room "ops" to update it, or create a note in room #other (no id, expectedRevision 0) and memory_forget this one if it should move.`,
		);

		// memory_read with scope: "room" lists room notes cleanly.
		const readRes = await env.call("memory_read", { scope: "room" }, h);
		expect(readRes.isError).toBe(false);
		expectHas(readRes.text, ["1 note matching, of 1 in the user scope and room #ops", `## [${saved.id}] Ownership\nscope: room #ops`]);
	} finally {
		await bare.cleanup();
	}
});

it("dreams exclude room scope from memory_read and dream_save", () => {
	const tools = dreamTools({ options: { host: env.workspace.host } } as unknown as DreamRun);
	const readDef = tools.find((t) => t.name === "memory_read")!;
	const saveDef = tools.find((t) => t.name === "dream_save")!;
	const readScopes = ((readDef.parameters as { properties: { scope: { anyOf: { const: string }[] } } }).properties.scope.anyOf).map((x) => x.const);
	const saveScopes = ((saveDef.parameters as { properties: { scope: { anyOf: { const: string }[] } } }).properties.scope.anyOf).map((x) => x.const);
	expect(readScopes).toEqual(["user", "project"]);
	expect(saveScopes).toEqual(["user", "project"]);
	expect(readDef.description).not.toContain("chatrooms");
});
