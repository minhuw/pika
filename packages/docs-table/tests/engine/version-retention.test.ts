import { describe, expect, it } from "vitest";
import { TableEngine } from "../../src/engine/index.ts";
import { openDatabase } from "./database.ts";
import { COLUMNS, OWNER, World } from "./world.ts";

const insert = (rowId: string, name: string) => [{ op: "rows.insert" as const, rows: [{ rowId, cells: { col_name: name } }], place: "start" as const }];

describe("table version retention", () => {
	it("keeps a renamed automatic version when trimHistory drops versions, and its content stays intact", () => {
		const world = new World(1);
		const { engine } = world;
		engine.recordVersion({ id: "ver_initial", kind: "auto", at: world.now });
		world.now += 60_000;
		engine.edit({ changeId: "c1", author: OWNER, ops: insert("row_a", "A") });
		engine.recordVersion({ id: "ver_named_auto", kind: "auto", at: world.now });
		engine.renameVersion("ver_named_auto", "Submitted to reviewers");
		world.now += 60_000;
		engine.edit({ changeId: "c2", author: OWNER, ops: insert("row_b", "B") });
		engine.recordVersion({ id: "ver_latest", kind: "auto", at: world.now });
		world.now += 60_000;
		engine.edit({ changeId: "c3", author: OWNER, ops: insert("row_c", "C") });
		const { droppedVersions } = engine.trimHistory(1);
		expect(droppedVersions).toContain("ver_initial");
		expect(droppedVersions).not.toContain("ver_named_auto");
		expect(droppedVersions).not.toContain("ver_latest");
		expect(engine.versions().find((version) => version.id === "ver_named_auto")).toMatchObject({ id: "ver_named_auto", kind: "auto", name: "Submitted to reviewers" });
		const old = engine.openVersion("ver_named_auto");
		const { message } = old.openQuery("old", { query: { definition: {} }, windows: [{ from: 0, to: 10 }] });
		expect(message.windows[0]!.rows.map((row) => row.cells.col_name)).toEqual(["A"]);
	});

	it("keeps the version before a change that can still be taken back when trimming history", () => {
		const world = new World(2);
		const { engine } = world;
		engine.recordVersion({ id: "ver_base", kind: "auto", at: world.now });
		world.now += 60_000;
		engine.edit({ changeId: "c1", author: OWNER, ops: insert("row_a", "A") });
		engine.recordVersion({ id: "ver_before_c2", kind: "auto", at: world.now });
		world.now += 60_000;
		engine.edit({ changeId: "c2", author: OWNER, ops: insert("row_b", "B") });
		engine.recordVersion({ id: "ver_after_c2", kind: "auto", at: world.now });
		const { droppedVersions } = engine.trimHistory(1);
		expect(droppedVersions).toContain("ver_base");
		expect(droppedVersions).not.toContain("ver_before_c2");
		expect(droppedVersions).not.toContain("ver_after_c2");
		expect(engine.change("c2")?.revertible).toBe(true);
		expect(engine.reverse({ changeId: "rev_c2", author: OWNER, target: "c2" }).result.refused).toEqual([]);
	});

	it("adds the summary column to an older table and reads versions without one", () => {
		const sql = openDatabase();
		sql.exec("CREATE TABLE tbl_versions (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT, authors TEXT NOT NULL, bytes INTEGER NOT NULL)");
		sql.exec("INSERT INTO tbl_versions (id, seq, at, kind, name, authors, bytes) VALUES ('ver_old', 1, 10, 'auto', NULL, '[]', 0)");
		const engine = new TableEngine(sql, { now: () => 100 });
		expect(engine.versions()).toMatchObject([{ id: "ver_old", createdAt: 10, kind: "auto", bytes: 0 }]);
		expect(engine.versions()[0]).not.toHaveProperty("summary");
		engine.create({ changeId: "create", author: OWNER }, { revision: 1, columns: COLUMNS, primaryColumnId: "col_name", views: [{ id: "viw_table", name: "Table", type: "table", columns: [] }] });
		engine.recordVersion({ id: "ver_sum", kind: "auto", at: 20, summary: "Updated names" });
		expect(engine.versions().find((version) => version.id === "ver_sum")).toMatchObject({ summary: "Updated names" });
		engine.renameVersion("ver_sum", "Named");
		expect(engine.versions().find((version) => version.id === "ver_sum")).toMatchObject({ name: "Named", summary: "Updated names" });
		engine.recordVersion({ id: "ver_secret", kind: "auto", at: 30, summary: "Set DB_PASSWORD=supersecret" });
		expect(engine.versions().find((version) => version.id === "ver_secret")?.summary).not.toContain("supersecret");
	});
});
