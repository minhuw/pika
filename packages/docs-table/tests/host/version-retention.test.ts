import type { DocumentStorage } from "@pika/documents/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ada, ID, insert, NAME, pass, rowId, type Setup, set, setup } from "./setup.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
let made: Setup | undefined;
beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(Date.UTC(2025, 0, 6, 10, 0));
});
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});

async function start(count = 5) {
	made = await setup(count);
	const first = await made.open();
	return { ...made, server: made.tables.table(ID), agent: made.tables.tableAgent(ada), ...first };
}

describe("table versions under retention", () => {
	it("keeps a renamed automatic version when trimHistory drops versions", async () => {
		const world = await start();
		for (let i = 0; i < 4; i++) {
			await pass(11 * 60_000);
			world.table.edit(set(rowId(i), `v${i}`));
			await pass();
		}
		const before = world.server.listVersions().items;
		const target = before[1]!;
		expect(target.kind).toBe("auto");
		world.server.execute({ type: "version.name", versionId: target.id, name: "Submitted to reviewers" });
		const engine = world.server.reads as unknown as { trimHistory(budget: number): { droppedVersions: string[] } };
		const { droppedVersions } = engine.trimHistory(1);
		expect(droppedVersions).not.toContain(target.id);
		const after = world.server.listVersions().items;
		expect(after.find((version) => version.id === target.id)).toMatchObject({ id: target.id, kind: "auto", name: "Submitted to reviewers" });
		const old = world.server.reads.openVersion(target.id);
		const rows = old.rowMessages([rowId(0), rowId(1), rowId(2)]).map((message) => message.row?.cells[NAME]);
		expect(rows).toEqual(["v0", "v1", "n2"]);
	});

	it("keeps a named automatic version when page history is over its budget", async () => {
		const world = await start();
		for (let i = 0; i < 3; i++) {
			await pass(11 * 60_000);
			world.table.edit(set(rowId(i), `v${i}`));
			await pass();
		}
		const versions = world.server.listVersions().items;
		const named = versions.at(-1)!;
		expect(named.kind).toBe("auto");
		world.server.execute({ type: "version.name", versionId: named.id, name: "Submitted to reviewers" });
		// Force the page history over its 8 MiB budget without writing 8 MiB of pages.
		const storage = (world.server as unknown as { storage: DocumentStorage }).storage;
		storage.putRecord("page-past", "bytes", 9 * 1024 * 1024);
		for (let i = 0; i < 64; i++) world.server.edit({ changeId: `chg_m${i}`, ops: set(rowId(4), `m${i}`) });
		while (world.server.maintain());
		const after = world.server.listVersions().items;
		expect(after.find((version) => version.id === named.id)).toMatchObject({ id: named.id, kind: "auto", name: "Submitted to reviewers" });
		expect(after.length).toBeLessThan(versions.length + 64);
	});

	it("keeps a named version and the version before a revertible change across many days, and reverts", async () => {
		const world = await start();
		await pass(11 * 60_000);
		world.table.edit(set(rowId(0), "a"));
		await pass();
		world.agent.editRows(ID, [{ update: rowId(1), cells: { [NAME]: "agent" }, expected: { [NAME]: "n1" } }], { changeId: "chg_keep" });
		const base = world.server.listVersions().items[0]!;
		expect(base.kind).toBe("auto");
		world.server.execute({ type: "version.create", versionId: "ver_named", name: "Submitted to reviewers" });
		for (let day = 1; day <= 3; day++) {
			vi.setSystemTime(Date.now() + DAY_MS);
			world.table.edit(set(rowId(2), `d${day}`));
			await pass();
		}
		const items = world.server.listVersions().items;
		const ids = new Set(items.map((version) => version.id));
		expect(ids.has("ver_named")).toBe(true);
		expect(ids.has(base.id)).toBe(true);
		const reverting = world.session.revertChange("chg_keep");
		await pass(1_000);
		expect(await reverting).toMatchObject({ ok: true });
	}, 60_000);

	it("thins old automatic versions by day while keeping named ones", async () => {
		const world = await start();
		for (let i = 1; i <= 4; i++) {
			await pass(60_000);
			world.server.execute({ type: "version.create", versionId: `ver_u${i}`, name: `u${i}` });
			world.server.execute({ type: "version.name", versionId: `ver_u${i}`, name: null });
		}
		await pass(60_000);
		world.server.execute({ type: "version.create", versionId: "ver_named", name: "Submitted to reviewers" });
		// Forty days later, the old day keeps only its last automatic version; the named one stays too.
		vi.setSystemTime(Date.now() + 40 * DAY_MS);
		world.table.edit(set(rowId(2), "day40"));
		await pass();
		vi.setSystemTime(Date.now() + DAY_MS);
		world.table.edit(set(rowId(2), "day41"));
		await pass();
		const ids = new Set(world.server.listVersions().items.map((version) => version.id));
		expect(ids.has("ver_u1")).toBe(false);
		expect(ids.has("ver_u2")).toBe(false);
		expect(ids.has("ver_u3")).toBe(false);
		expect(ids.has("ver_u4")).toBe(true);
		expect(ids.has("ver_named")).toBe(true);
	}, 60_000);

	it("stores a summary on a script version, keeps it when renamed, and reads older rows without one", async () => {
		const world = await start();
		const outcome = world.server.runScript({ agent: ada, turnId: "t", changeId: "chg_sum", summary: "Updated names" }, (table) => {
			table.editRows([{ update: rowId(1), cells: { [NAME]: "agent" }, expected: { [NAME]: "n1" } }]);
			return { output: "ok" };
		});
		expect(outcome).toMatchObject({ ok: true });
		const items = world.server.listVersions().items;
		expect(items[0]).toMatchObject({ kind: "auto", summary: "Updated names" });
		world.server.execute({ type: "version.name", versionId: items[0]!.id, name: "Renamed" });
		expect(world.server.listVersions().items.find((version) => version.id === items[0]!.id)).toMatchObject({ name: "Renamed", summary: "Updated names" });
	});

	it("restores the listed initial version after insert, undo, insert, and three idle days", async () => {
		const world = await start(0);
		const initial = world.server.listVersions().items.at(-1)!;
		expect(initial.id).toBe("ver_initial");
		world.table.edit(insert(rowId(0), null, "first"));
		await pass();
		vi.setSystemTime(Date.now() + 11 * 60_000);
		const undoing = world.table.undo();
		await pass();
		expect(await undoing).toMatchObject({ refused: [] });
		world.table.edit(insert(rowId(1), null, "second"));
		await pass();
		vi.setSystemTime(Date.now() + 3 * DAY_MS);
		const restoring = world.session.restoreVersion(initial.id);
		await pass(1_000);
		const restored = await restoring;
		expect(restored.kind).toBe("restore");
		expect(world.server.listVersions().items.some((version) => version.id === initial.id)).toBe(true);
		expect(world.server.reads.openVersion(initial.id).rowMessages([rowId(0)])[0]!.row).toBeNull();
	}, 60_000);

	it("redacts credentials in a table script summary before storage and after reload", async () => {
		const world = await start();
		const outcome = world.server.runScript(
			{ agent: ada, turnId: "t", changeId: "chg_secret", summary: "Set DB_PASSWORD=supersecret, X-API-Key: xkey-secret and Bearer secret.token" },
			(table) => {
				table.editRows([{ update: rowId(1), cells: { [NAME]: "agent" }, expected: { [NAME]: "n1" } }]);
				return { output: "ok" };
			},
		);
		expect(outcome).toMatchObject({ ok: true });
		const version = world.server.listVersions().items[0]!;
		expect(version.summary).toContain("[redacted]");
		expect(version.summary).not.toContain("supersecret");
		expect(version.summary).not.toContain("xkey-secret");
		expect(version.summary).not.toContain("secret.token");
		const storage = (world.server as unknown as { storage: DocumentStorage }).storage;
		const meta = storage.getRecord("meta", "meta") as { lastChange?: { summary?: string } };
		expect(meta.lastChange?.summary).toContain("[redacted]");
		const raw = world.db.exec("SELECT id, name, summary FROM tbl_versions WHERE id = ?", version.id);
		expect(raw).toMatchObject([{ id: version.id, summary: version.summary }]);
		for (const secret of ["supersecret", "xkey-secret", "secret.token"]) {
			expect(JSON.stringify(meta), secret).not.toContain(secret);
			expect(JSON.stringify(raw), secret).not.toContain(secret);
		}
		world.tables.hibernate(ID);
		const reloaded = world.tables.table(ID);
		const again = reloaded.listVersions().items.find((item) => item.id === version.id);
		expect(again?.summary).toBe(version.summary);
		expect(JSON.stringify(again)).not.toContain("supersecret");
		expect(JSON.stringify(reloaded.listVersions().items)).not.toContain("xkey-secret");
	});

	it("enforces retention immediately when a named version is unnamed", async () => {
		const world = await start();
		await pass(60_000);
		world.server.execute({ type: "version.create", versionId: "ver_keep", name: "Submitted to reviewers" });
		await pass(60_000);
		world.server.execute({ type: "version.create", versionId: "ver_auto", name: "Temporary" });
		world.server.execute({ type: "version.name", versionId: "ver_auto", name: null });
		vi.setSystemTime(Date.now() + 40 * DAY_MS);
		expect(world.server.listVersions().items.some((version) => version.id === "ver_keep")).toBe(true);
		world.server.execute({ type: "version.name", versionId: "ver_keep", name: null });
		expect(world.server.listVersions().items.some((version) => version.id === "ver_keep")).toBe(false);
	});
});
