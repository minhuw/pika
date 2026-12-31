/** What a document lets go of: records and blobs nobody can ask for any more, also those that older builds left behind. */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { type AuthorityEvent, DocumentAuthority } from "../src/authority.ts";
import { DocumentHub, type HubConnection } from "../src/hub.ts";
import { type AgentChange, type CommentBatch, DOCUMENT_LIMITS as LIMITS, type DocumentCommand, type JsonObject, type JsonValue, type ProposalRef } from "../src/index.ts";
import type { DocumentTypeModule, PlaceDelta } from "../src/module.ts";
import { createMemoryStorage } from "../src/storage.ts";
import { createTestModule, testAnchor } from "../src/testing.ts";
import { anchorsOf } from "../src/text.ts";
import { WIRE_VERSION } from "../src/wire.ts";

const ada = { sessionId: "ada", name: "Ada" };
const settings = (doc: Y.Doc) => doc.getMap<string>("settings");

/** The test type, whose settings can be decided one by one, as the slides of a deck. */
function placedModule(): DocumentTypeModule {
	const module = createTestModule();
	return {
		...module,
		apply(doc, ops) {
			for (const op of ops) settings(doc).set(String(op.key), String(op.content));
			return { summary: "Set", anchors: [], output: "done" };
		},
		reviewPlaces: {
			compare(before, after) {
				const keys = new Set([...settings(before).keys(), ...settings(after).keys()]);
				return [...keys].sort().flatMap((key): PlaceDelta[] => {
					const [old, next] = [settings(before).get(key) ?? null, settings(after).get(key) ?? null];
					return old === next ? [] : [{ key, label: key, kind: "replaced", payload: { old, next } }];
				});
			},
			inspect: (live, places) =>
				new Map(places.flatMap(({ key, payload }) => ((settings(live).get(key) ?? null) === (payload as { old: string | null }).old ? [] : [[key, "Changed since"] as const]))),
			write(live, places) {
				live.transact(() => {
					for (const { key, payload } of places) {
						const { next } = payload as { next: string | null };
						if (next === null) settings(live).delete(key);
						else settings(live).set(key, next);
					}
				});
			},
		},
	};
}

function setup(module = createTestModule(), source = "one two three") {
	const storage = createMemoryStorage();
	const events: AuthorityEvent[] = [];
	let clock = 0;
	let calls = 0;
	const options = { storage, module, now: () => ++clock, emit: (event: AuthorityEvent) => void events.push(event) };
	const authority = DocumentAuthority.create(options, { id: "doc", title: "Test", source });
	/** What an open window has. */
	const window = new Y.Doc();
	Y.applyUpdate(window, authority.encodeState());
	return {
		storage,
		events,
		authority,
		do: (command: DocumentCommand, entryId?: string) => authority.execute(command, entryId),
		change: (id: string) => authority.changes().find((change) => change.id === id),
		append: (content: string, changeId = `call_${++calls}`) => authority.applyAgentEdit({ agent: ada, turnId: "turn", changeId, ops: [{ op: "append", content }] }),
		/** Sets `a` and `b`, two places of one change. */
		setBoth: (changeId: string, value = changeId) =>
			authority.applyAgentEdit({ agent: ada, turnId: "turn", changeId, ops: [{ op: "set", key: "a", content: value }, { op: "set", key: "b", content: value }] }),
		/** An owner update that changes nothing, but counts for the log. */
		touch: () => authority.applyOwnerUpdate(Y.encodeStateAsUpdate(authority.doc, authority.stateVector())),
		/** As many settled changes as a document keeps, the newest ones. */
		fill() {
			for (let i = 0; i < LIMITS.settledChanges; i++) {
				const change = { id: `old_${i}`, author: { kind: "agent", agent: ada }, turnId: "turn", createdAt: 1, summary: "Old", anchors: [], status: "kept", revertible: false, seq: 0, output: "" };
				storage.putRecord("change", change.id, change as unknown as JsonValue);
			}
		},
		windowAnchors() {
			for (const event of events.splice(0)) if (event.type === "update") Y.applyUpdate(window, event.bytes);
			return [...anchorsOf(window).keys()];
		},
		reload: () => new DocumentAuthority(options),
	};
}
type World = ReturnType<typeof setup>;
/** The storage as a build before the cleanup left it. */
function asOlderBuild({ storage }: World): void {
	const { tidied: _tidied, ...meta } = storage.getRecord("meta", "meta") as JsonObject;
	storage.putRecord("meta", "meta", meta);
}
const placesOf = ({ storage }: World) => storage.blobKeys("change-places:");

describe("what takes back single places", () => {
	it("stays while a place is pending or a revert can be undone, and goes once all are kept", () => {
		const world = setup(placedModule());
		world.setBoth("chg_one");
		expect(world.change("chg_one")?.places).toHaveLength(2);
		expect(placesOf(world)).toEqual(["change-places:chg_one"]);

		// Reverted in pieces and as a whole, and back: each step needs it again.
		world.do({ type: "change.revert", changeId: "chg_one", placeKey: "a" });
		world.do({ type: "change.revert", changeId: "chg_one" });
		expect(world.change("chg_one")).toMatchObject({ status: "reverted" });
		expect(placesOf(world)).toHaveLength(1);
		world.do({ type: "change.undoRevert", changeId: "chg_one" });
		world.do({ type: "change.undoRevert", changeId: "chg_one", placeKey: "a" });
		world.do({ type: "change.revert", changeId: "chg_one", placeKey: "b" });
		expect([settings(world.authority.doc).get("a"), settings(world.authority.doc).get("b")]).toEqual(["chg_one", undefined]);
		world.do({ type: "change.undoRevert", changeId: "chg_one", placeKey: "b" });
		expect(placesOf(world)).toHaveLength(1);

		world.do({ type: "change.keep", changeId: "chg_one", placeKey: "a" });
		expect(placesOf(world)).toHaveLength(1);
		world.do({ type: "change.keep", changeId: "chg_one", placeKey: "b" });
		expect(world.change("chg_one")).toMatchObject({ status: "kept" });
		expect(placesOf(world)).toEqual([]);

		world.setBoth("chg_two");
		world.do({ type: "change.keep", changeId: "chg_two" });
		expect(placesOf(world)).toEqual([]);
		// The whole change can still be taken back: that needs the history only.
		expect(world.do({ type: "change.revert", changeId: "chg_two" })).toMatchObject({ status: "reverted" });
		expect(settings(world.authority.doc).get("a")).toBe("chg_one");
	});

	it("goes with a change that is forgotten", () => {
		const world = setup(placedModule());
		world.setBoth("chg_one");
		world.do({ type: "change.revert", changeId: "chg_one" });
		expect(placesOf(world)).toHaveLength(1);
		world.fill();
		world.setBoth("chg_two");
		world.do({ type: "change.keep", changeId: "chg_two" });
		for (let i = 0; i < 200; i++) world.touch();
		expect(world.change("chg_one")).toBeUndefined();
		expect(placesOf(world)).toEqual([]);
	});

	it("stays with a change that is taken back or brought back while the log is written into one piece, behind 500 newer ones", () => {
		const whole = { changeId: "chg_one" };
		const place = { changeId: "chg_one", placeKey: "a" };
		/** Everything up to `act`, whose first update makes the authority forget what is beyond the limit. */
		const before = (prepare: (world: World) => void) => {
			const world = setup(placedModule());
			world.setBoth("chg_gone");
			world.do({ type: "change.revert", changeId: "chg_gone" });
			world.setBoth("chg_one");
			prepare(world);
			world.fill();
			while (world.events.filter((event) => event.type === "update").length < 199) world.touch();
			expect(placesOf(world)).toHaveLength(2);
			return world;
		};
		const values = ({ authority }: World) => ["a", "b"].map((key) => settings(authority.doc).get(key));
		const compacted = (world: World) => {
			expect(world.change("chg_gone")).toBeUndefined();
			expect(placesOf(world)).toEqual(["change-places:chg_one"]);
		};

		const undone = before((world) => world.do({ type: "change.revert", ...whole }));
		expect(undone.do({ type: "change.undoRevert", ...whole })).toMatchObject({ status: "pending" });
		compacted(undone);
		expect(undone.do({ type: "change.revert", ...place })).toMatchObject({ status: "pending" });
		expect(values(undone)).toEqual([undefined, "chg_one"]);

		// Its last place was reverted, so the change is settled, and one place comes back.
		const piece = before((world) => {
			world.do({ type: "change.revert", ...place });
			world.do({ type: "change.revert", changeId: "chg_one", placeKey: "b" });
		});
		expect(piece.do({ type: "change.undoRevert", ...place })).toMatchObject({ status: "pending" });
		compacted(piece);
		piece.do({ type: "change.revert", ...place });
		expect(values(piece)).toEqual([undefined, undefined]);

		// Kept because too many others waited: it still has its places, and can be taken back.
		const kept = before((world) => {
			const record = world.storage.getRecord("change", "chg_one") as JsonObject;
			world.storage.putRecord("change", "chg_one", { ...record, status: "kept" });
		});
		expect(kept.do({ type: "change.revert", ...whole })).toMatchObject({ status: "reverted" });
		compacted(kept);
		kept.do({ type: "change.undoRevert", ...whole });
		kept.do({ type: "change.revert", ...place });
		expect(values(kept)).toEqual([undefined, "chg_one"]);
	});

	it("is cleaned up once in a document of an older build, and only where nothing needs it", () => {
		const world = setup(placedModule());
		world.setBoth("chg_pending");
		world.setBoth("chg_kept");
		world.do({ type: "change.keep", changeId: "chg_kept" });
		world.setBoth("chg_reverted");
		world.do({ type: "change.revert", changeId: "chg_reverted" });
		for (const id of ["chg_kept", "chg_gone"]) world.storage.putBlob(`change-places:${id}`, new Uint8Array([1]));
		world.reload();
		expect(placesOf(world)).toHaveLength(4);
		asOlderBuild(world);
		const again = world.reload();
		expect(placesOf(world).sort()).toEqual(["change-places:chg_pending", "change-places:chg_reverted"]);
		expect(again.execute({ type: "change.undoRevert", changeId: "chg_reverted" })).toMatchObject({ status: "pending" });
		world.storage.putBlob("change-places:chg_later", new Uint8Array([1]));
		world.reload();
		expect(placesOf(world)).toContain("change-places:chg_later");
	});
});

describe("receipts of comment commands", () => {
	const create = (world: World): DocumentCommand => ({ type: "thread.create", threadId: "thr_1", messageId: "msg_1", anchor: testAnchor(world.authority.doc, "two"), text: "a private word" });

	it("keep no words, answer a repeat, and never bring a deleted comment back", () => {
		const world = setup();
		const command = create(world);
		expect(world.do(command, "entry_1")).toMatchObject({ id: "thr_1", messages: [{ text: "a private word" }] });
		world.do({ type: "thread.delete", threadId: "thr_1" }, "entry_2");
		expect(world.storage.listRecords("cmd")).toEqual([{ result: null, at: expect.any(Number) }, { result: null, at: expect.any(Number) }]);
		for (const authority of [world.authority, world.reload()]) {
			expect(authority.execute(command, "entry_1")).toBeNull();
			expect(authority.threads()).toEqual([]);
		}
	});

	it("of an older build are made small once, and none is lost", () => {
		const world = setup();
		const command = create(world);
		const thread = world.do(command, "entry_1");
		world.do({ type: "thread.delete", threadId: "thr_1" }, "entry_2");
		world.storage.putRecord("cmd", "entry_1", { result: thread });
		world.storage.putRecord("cmd", "entry_2", { result: null });
		asOlderBuild(world);
		const authority = world.reload();
		expect(world.storage.recordIds("cmd")).toEqual(["entry_1", "entry_2"]);
		const small = world.storage.listRecords("cmd");
		expect(JSON.stringify(small)).not.toContain("private");
		expect(authority.execute(command, "entry_1")).toBeNull();
		expect(authority.threads()).toEqual([]);
		world.reload();
		expect(world.storage.listRecords("cmd")).toEqual(small);
	});

	it("reach a client as an `ack` that older ones know already", () => {
		const world = setup();
		const sent: string[] = [];
		const connection: HubConnection = { clientId: 1, send: (data) => void (typeof data === "string" && sent.push(data)), close: () => {} };
		const hub = new DocumentHub({ authority: () => world.authority, connections: () => [connection], now: () => 1 });
		const command = create(world);
		for (const n of [1, 2]) hub.receive(connection, JSON.stringify({ t: "command", n, id: "entry_1", command }));
		expect(sent.map((text) => JSON.parse(text))).toMatchObject([{ t: "ack", n: 1, result: { id: "thr_1" } }, { t: "ack", n: 2, result: null }]);
	});
});

it("tells no window the request that delivers a batch, also not one that an older build stored", () => {
	const world = setup();
	const batch: CommentBatch = { id: "bat", to: { ...ada, conversationId: "cc_1" }, threadIds: [], createdAt: 1, delivery: "announced", frozenAnnouncement: "Read this", frozenPayload: "large" };
	world.storage.putRecord("batch", "bat", batch as unknown as JsonValue);
	const sent: string[] = [];
	const connection: HubConnection = { clientId: undefined, send: (data) => void (typeof data === "string" && sent.push(data)), close: () => {} };
	const authority = world.reload();
	const hub = new DocumentHub({ authority: () => authority, connections: () => [connection], now: () => 1 });
	hub.receive(connection, JSON.stringify({ t: "hello", wire: WIRE_VERSION, clientId: 1, vector: "AA==" }));
	hub.publish({ type: "batch", batch });
	const { frozenPayload: _, ...told } = batch;
	expect(sent.map((text) => JSON.parse(text))).toMatchObject([{ t: "hello", batches: [told] }, { t: "event", event: { batch: told } }]);
	expect(sent.join()).not.toContain("frozenPayload");
});

describe("the anchors of an accepted proposal", () => {
	const accept = (world: World, content: string): AgentChange => {
		world.do({ type: "agent.writes", mode: "review" });
		const { proposals } = world.append(content) as unknown as { proposals: ProposalRef[] };
		world.do({ type: "proposal.accept", items: proposals });
		world.do({ type: "agent.writes", mode: "direct" });
		return world.change(proposals[0]!.id)!;
	};
	const keys = ({ authority }: World) => [...anchorsOf(authority.doc).keys()];

	it("go when a later decision pushes it out of the list, in open windows too", () => {
		const world = setup();
		const first = accept(world, " first");
		expect(keys(world)).toEqual([`change:${first.id}:0`]);
		world.fill();
		const second = accept(world, " second");
		expect(world.change(first.id)).toBeUndefined();
		expect(keys(world)).toEqual([`change:${second.id}:0`]);
		expect(world.windowAnchors()).toEqual(keys(world));
		expect([...anchorsOf(world.reload().doc).keys()]).toEqual(keys(world));
	});

	it("go when the log is written into one piece, and the change that caused it can still be reverted", () => {
		const world = setup();
		const accepted = accept(world, " accepted");
		world.do({ type: "thread.create", threadId: "thr_1", messageId: "msg_1", anchor: testAnchor(world.authority.doc, "two"), text: "Why?" });
		world.fill();
		world.append(" kept", "chg_kept");
		world.do({ type: "change.keep", changeId: "chg_kept" });
		// One less than what makes the next update the one that compacts.
		while (world.events.filter((event) => event.type === "update").length < 199) world.touch();
		expect(keys(world)).toContain(`change:${accepted.id}:0`);
		world.append(" last", "chg_last");
		expect(world.change(accepted.id)).toBeUndefined();
		expect(keys(world).sort()).toEqual(["change:chg_last:0", "thread:thr_1"]);
		expect(world.windowAnchors().sort()).toEqual(keys(world).sort());
		const reloaded = world.reload();
		expect(reloaded.encodeState()).toEqual(world.authority.encodeState());
		expect(reloaded.execute({ type: "change.revert", changeId: "chg_last" })).toMatchObject({ status: "reverted" });
		expect(reloaded.doc.getText("body").toString()).toBe("one two three accepted kept");
	});
});
