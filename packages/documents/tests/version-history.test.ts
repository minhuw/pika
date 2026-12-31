import * as Y from "yjs";
import { afterEach, describe, expect, it } from "vitest";
import { DocumentAuthority } from "../src/authority.ts";
import type { DocumentTypeModule } from "../src/module.ts";
import { createMemoryStorage } from "../src/storage.ts";
import { createTestModule } from "../src/testing.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Monday 10:00 UTC. */
const MONDAY = Date.UTC(2025, 0, 6, 10, 0);
const ada = { sessionId: "session-ada", name: "Ada" };
const bob = { sessionId: "session-bob", name: "Bob" };
const opened: DocumentAuthority[] = [];
afterEach(() => {
	for (const authority of opened.splice(0)) authority.destroy();
});

function setup(start = MONDAY, options: { snapshotBytes?: number; source?: string; module?: DocumentTypeModule } = {}) {
	let clock = start;
	const storage = createMemoryStorage();
	const module = options.module ?? createTestModule();
	const config = {
		storage,
		module,
		now: () => clock,
		emit: () => {},
		...(options.snapshotBytes !== undefined && { snapshotBytes: options.snapshotBytes }),
	};
	const authority = DocumentAuthority.create(config, { id: "doc", title: "Doc", source: options.source ?? "start" });
	opened.push(authority);
	const setClock = (at: number) => {
		clock = at;
	};
	const editOn = (target: DocumentAuthority, change: (doc: Y.Doc) => void) => {
		const client = new Y.Doc();
		Y.applyUpdate(client, target.encodeState());
		const before = Y.encodeStateVector(client);
		change(client);
		const update = Y.encodeStateAsUpdate(client, before);
		client.destroy();
		target.applyOwnerUpdate(update);
	};
	const edit = (change: (doc: Y.Doc) => void) => editOn(authority, change);
	const agentEdit = (agent: typeof ada, changeId: string, content: string) =>
		authority.applyAgentEdit({ agent, turnId: `turn_${changeId}`, changeId, ops: [{ op: "append", content }] }).change;
	const reload = () => {
		const next = new DocumentAuthority(config);
		opened.push(next);
		return next;
	};
	return { storage, authority, setClock, edit, editOn, agentEdit, reload };
}

describe("version times", () => {
	it("stamps a pre-edit snapshot with when the content was last edited, and a named version with now", () => {
		const world = setup(MONDAY);
		const mondayEvening = MONDAY + 8 * HOUR;
		world.setClock(mondayEvening);
		world.edit((doc) => doc.getText("body").insert(5, " monday"));
		const tuesdayMorning = MONDAY + 23 * HOUR;
		world.setClock(tuesdayMorning);
		world.edit((doc) => doc.getText("body").insert(0, "tuesday "));
		const items = world.authority.listVersions().items;
		expect(items.map((version) => version.kind)).toEqual(["auto", "auto"]);
		expect(items[0]!.createdAt).toBe(mondayEvening);
		expect(items[0]!.createdAt).not.toBe(tuesdayMorning);
		// Naming the present state is stamped when the owner named it, not when the content last changed.
		world.authority.execute({ type: "version.create", versionId: "ver_named", name: "Draft" });
		const named = world.authority.listVersions().items.find((version) => version.id === "ver_named")!;
		expect(named.createdAt).toBe(tuesdayMorning);
		const later = tuesdayMorning + 2 * HOUR;
		world.setClock(later);
		world.authority.execute({ type: "version.create", versionId: "ver_named2", name: "Draft 2" });
		expect(world.authority.listVersions().items.find((version) => version.id === "ver_named2")!.createdAt).toBe(later);
	});

	it("falls back to now when the content time is missing or invalid", () => {
		const world = setup(MONDAY);
		world.setClock(MONDAY + 5 * MIN);
		world.edit((doc) => doc.getText("body").insert(0, "x"));
		const meta = world.storage.getRecord("meta", "meta") as Record<string, unknown>;
		world.storage.putRecord("meta", "meta", { ...meta, updatedAt: 0 } as never);
		const reloaded = world.reload();
		const later = MONDAY + 20 * MIN;
		world.setClock(later);
		world.editOn(reloaded, (doc) => doc.getText("body").insert(0, "y"));
		expect(reloaded.listVersions().items[0]!.createdAt).toBe(later);
	});
});

describe("version summaries", () => {
	it("carries a change summary onto the next version and reads old versions without one", () => {
		const world = setup(MONDAY);
		world.setClock(MONDAY + 1_000);
		world.agentEdit(ada, "chg_1", " one");
		world.setClock(MONDAY + 2_000);
		world.agentEdit(bob, "chg_2", " two");
		expect(world.authority.listVersions().items[0]).toMatchObject({ kind: "auto", summary: "append" });
		world.authority.execute({ type: "version.create", versionId: "ver_named", name: "Draft" });
		expect(world.authority.listVersions().items.find((version) => version.id === "ver_named")?.summary).toBe("append");
		const reloaded = world.reload();
		expect(reloaded.listVersions().items.find((version) => version.id === "ver_named")?.summary).toBe("append");
		// A snapshot stored by an older build has no summary and still reads cleanly.
		world.storage.putRecord("version", "ver_legacy", {
			id: "ver_legacy",
			createdAt: MONDAY - DAY,
			authors: [{ kind: "owner" }],
			kind: "auto",
			bytes: 1,
			seq: 99,
		} as never);
		const legacy = reloaded.listVersions(undefined, 200).items.find((version) => version.id === "ver_legacy");
		expect(legacy).toBeDefined();
		expect(legacy).not.toHaveProperty("summary");
		expect(JSON.parse(JSON.stringify(legacy))).toEqual(legacy);
	});

	it("sanitizes and bounds the summary stored on a version", () => {
		const base = createTestModule();
		const module: DocumentTypeModule = {
			...base,
			apply(doc, ops) {
				return { ...base.apply(doc, ops), summary: `Renamed\n rows with Bearer secret.token and pkn_abcdefghijklmnop ${"y".repeat(300)}` };
			},
		};
		const world = setup(MONDAY, { module });
		world.setClock(MONDAY + 1_000);
		world.agentEdit(ada, "chg_1", " one");
		world.setClock(MONDAY + 2_000);
		world.agentEdit(bob, "chg_2", " two");
		const summary = world.authority.listVersions().items[0]!.summary!;
		expect(summary).toContain("Renamed rows");
		expect(summary).not.toContain("secret.token");
		expect(summary).not.toContain("pkn_abcdefghijklmnop");
		expect(summary.length).toBeLessThanOrEqual(140);
	});

	it("redacts ordinary credentials in a summary before persistence", () => {
		const base = createTestModule();
		const module: DocumentTypeModule = {
			...base,
			apply(doc, ops) {
				return {
					...base.apply(doc, ops),
					summary: "Use Bearer secret.token, DB_PASSWORD=supersecret, X-API-Key: xkey-secret, postgres://user:urlpass@db.example.com/app and sk-abcdefghijklmnop",
				};
			},
		};
		const world = setup(MONDAY, { module });
		world.setClock(MONDAY + 1_000);
		world.agentEdit(ada, "chg_1", " one");
		world.setClock(MONDAY + 2_000);
		world.agentEdit(bob, "chg_2", " two");
		const version = world.authority.listVersions().items[0]!;
		const summary = version.summary!;
		expect(summary).toContain("[redacted]");
		for (const secret of ["secret.token", "supersecret", "urlpass", "xkey-secret", "sk-abcdefghijklmnop"]) expect(summary, secret).not.toContain(secret);
		// The stored metadata and version record themselves are clean, and stay clean across a reload.
		const stored = world.storage.getRecord("version", version.id) as { summary?: string };
		expect(stored.summary).toBe(summary);
		const meta = world.storage.getRecord("meta", "meta") as { lastChange?: { summary?: string } };
		expect(meta.lastChange?.summary).toContain("[redacted]");
		for (const secret of ["supersecret", "xkey-secret", "secret.token", "sk-abcdefghijklmnop"]) {
			expect(JSON.stringify(stored), secret).not.toContain(secret);
			expect(JSON.stringify(meta), secret).not.toContain(secret);
		}
		const reloaded = world.reload();
		expect(reloaded.listVersions().items.find((item) => item.id === version.id)?.summary).toBe(summary);
	});
});

describe("version retention", () => {
	it("thins old automatic versions to one a day, keeping named ones and the base of a revertible change", () => {
		const world = setup(MONDAY);
		const initial = world.authority.listVersions().items[0]!;
		world.setClock(MONDAY + 10 * MIN);
		world.edit((doc) => doc.getText("body").insert(0, "a"));
		world.setClock(MONDAY + 20 * MIN);
		world.agentEdit(ada, "chg_keep", "b");
		const base = world.authority.listVersions().items[0]!;
		expect(base.createdAt).toBe(MONDAY + 10 * MIN);
		world.setClock(MONDAY + 30 * MIN);
		world.agentEdit(bob, "chg_other", "c");
		const newer = world.authority.listVersions().items[0]!;
		expect(newer.id).not.toBe(base.id);
		world.authority.execute({ type: "version.create", versionId: "ver_named", name: "Submitted to reviewers" });
		for (let day = 1; day <= 40; day++) {
			world.setClock(MONDAY + day * DAY);
			world.edit((doc) => doc.getText("body").insert(0, "x"));
		}
		const items = world.authority.listVersions(undefined, 500).items;
		const ids = new Set(items.map((version) => version.id));
		expect(ids.has("ver_named")).toBe(true);
		expect(ids.has(base.id)).toBe(true);
		expect(ids.has(newer.id)).toBe(true);
		expect(ids.has(initial.id)).toBe(false);
		expect(items.length).toBeLessThan(50);
		const reverted = world.authority.execute({ type: "change.revert", changeId: "chg_keep" });
		expect(reverted).toMatchObject({ id: "chg_keep", status: "reverted" });
	});

	it("keeps automatic snapshots within the byte budget, evicting the oldest unprotected ones and keeping named and revert bases", () => {
		const world = setup(MONDAY, { snapshotBytes: 5_000, source: "x".repeat(500) });
		const initial = world.authority.listVersions().items[0]!;
		world.setClock(MONDAY + 1_000);
		world.agentEdit(ada, "chg_1", " one");
		world.setClock(MONDAY + 2_000);
		world.authority.execute({ type: "version.create", versionId: "ver_named", name: "Keep me" });
		// Owner edits make automatic versions without changes that need a revert base.
		let firstAuto: string | undefined;
		for (let i = 0; i < 10; i++) {
			world.setClock(MONDAY + (i + 2) * 15 * MIN);
			world.edit((doc) => doc.getText("body").insert(0, `${i}`));
			const newest = world.authority.listVersions().items[0]!;
			if (firstAuto === undefined && newest.id !== "ver_named" && newest.id !== initial.id) firstAuto = newest.id;
		}
		const items = world.authority.listVersions(undefined, 500).items;
		const ids = new Set(items.map((version) => version.id));
		expect(ids.has("ver_named")).toBe(true);
		expect(ids.has(initial.id)).toBe(true);
		const autoBytes = items.filter((version) => !version.name).reduce((sum, version) => sum + version.bytes, 0);
		expect(autoBytes).toBeLessThanOrEqual(5_000);
		expect(items.length).toBeLessThan(12);
		expect(firstAuto).toBeDefined();
		expect(ids.has(firstAuto!)).toBe(false);
		const reverted = world.authority.execute({ type: "change.revert", changeId: "chg_1" });
		expect(reverted).toMatchObject({ id: "chg_1", status: "reverted" });
	});

	it("keeps the version being restored when the pre-restore snapshot thins old versions", () => {
		const world = setup(MONDAY);
		const initial = world.authority.listVersions().items[0]!;
		world.setClock(MONDAY + MIN);
		world.edit((doc) => doc.getText("body").insert(0, "a"));
		world.setClock(MONDAY + 11 * MIN);
		world.edit((doc) => doc.getText("body").insert(0, "b"));
		world.setClock(MONDAY + 3 * DAY);
		const restored = world.authority.execute({ type: "version.restore", versionId: initial.id, newVersionId: "ver_back" });
		expect(restored).toMatchObject({ id: "ver_back", kind: "restore" });
		expect(world.authority.doc.getText("body").toString()).toBe("start");
		const items = world.authority.listVersions(undefined, 200).items;
		expect(items.some((version) => version.id === initial.id)).toBe(true);
	});

	it("keeps the log entries that undoing a revert needs across compaction and later thinning", () => {
		const world = setup(MONDAY);
		world.setClock(MONDAY + 1_000);
		world.agentEdit(bob, "chg_b", " B");
		world.setClock(MONDAY + 2_000);
		expect(world.authority.execute({ type: "change.revert", changeId: "chg_b" })).toMatchObject({ id: "chg_b", status: "reverted" });
		world.setClock(MONDAY + 3_000);
		world.agentEdit(ada, "chg_a", " A");
		// Compaction with A pending: empty owner updates add log entries without changing content.
		const client = new Y.Doc();
		Y.applyUpdate(client, world.authority.encodeState());
		const empty = Y.encodeStateAsUpdate(client, world.authority.stateVector());
		client.destroy();
		for (let i = 0; i < 200; i++) world.authority.applyOwnerUpdate(empty);
		world.setClock(MONDAY + 4_000);
		expect(world.authority.execute({ type: "change.revert", changeId: "chg_a" })).toMatchObject({ id: "chg_a", status: "reverted" });
		// Naming a version three days later thins old versions and trims history again.
		world.setClock(MONDAY + 3 * DAY);
		world.authority.execute({ type: "version.create", versionId: "ver_later", name: "Later" });
		expect(world.authority.execute({ type: "change.undoRevert", changeId: "chg_b" })).toMatchObject({ id: "chg_b", status: "pending" });
	});

	it("enforces the snapshot byte budget when a version is unnamed", () => {
		const world = setup(MONDAY, { snapshotBytes: 1_200, source: "x".repeat(500) });
		const initial = world.authority.listVersions().items[0]!;
		world.authority.execute({ type: "version.name", versionId: initial.id, name: "Keep" });
		for (let i = 1; i <= 5; i++) {
			world.setClock(MONDAY + i * 15 * MIN);
			world.edit((doc) => doc.getText("body").insert(0, `${i}`));
		}
		const before = world.authority.listVersions(undefined, 200).items;
		expect(before.some((version) => version.id === initial.id && version.name === "Keep")).toBe(true);
		expect(before.filter((version) => !version.name).reduce((sum, version) => sum + version.bytes, 0)).toBeLessThanOrEqual(1_200);
		world.authority.execute({ type: "version.name", versionId: initial.id, name: "" });
		const after = world.authority.listVersions(undefined, 200).items;
		expect(after.some((version) => version.id === initial.id)).toBe(false);
		expect(after.filter((version) => !version.name).reduce((sum, version) => sum + version.bytes, 0)).toBeLessThanOrEqual(1_200);
		const reloaded = world.reload();
		const again = reloaded.listVersions(undefined, 200).items;
		expect(again.some((version) => version.id === initial.id)).toBe(false);
		expect(world.storage.getRecord("version", initial.id)).toBeUndefined();
	});
});
