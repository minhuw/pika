import type { TableColumn, TableOp } from "@pika/documents/table";
import { afterAll, describe, expect, it, onTestFailed } from "vitest";
import { type LiveQuery, TableEngine } from "../../src/engine/index.ts";
import type { PlainRow } from "./naive.ts";
import { checkColumns, checkOrder } from "./sql-columns.ts";
import { step } from "./steps.ts";
import { ADA, OWNER, PI, World } from "./world.ts";

const SEEDS = process.env.PIKA_TABLE_SEED ? [Number(process.env.PIKA_TABLE_SEED)] : Array.from({ length: Number(process.env.PIKA_TABLE_SEEDS ?? 30) }, (_, i) => 5_000 + i);
const ALL = { query: { definition: {} }, windows: [{ from: 0, to: 500 }] };
const rowsOf = (opened: ReturnType<TableEngine["openQuery"]>) => opened.message.windows[0]!.rows.map(({ id, cells }) => ({ id, cells }));
/** A restored row was edited now, by the owner. */
const content = (rows: PlainRow[]) => rows.map(({ id, cells: { col_edit: _at, col_editby: _by, ...cells } }) => ({ id, cells }));

describe("versions", () => {
	it.each(SEEDS)("seed %i: old versions read as they were, before and after trimming, and can be restored", (seed) => {
		onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
		const world = new World(seed);
		const { engine, random } = world;
		const versions = new Map<string, PlainRow[]>();
		const check = () => {
			expect(rowsOf(engine.openQuery("now", ALL))).toEqual(world.rows);
			for (const [id, rows] of versions) expect(rowsOf(engine.openVersion(id).openQuery("old", ALL)), id).toEqual(rows);
			engine.reset();
		};
		for (let i = 0; i < 50; i++) {
			world.now += 60_000;
			const author = random.pick([OWNER, PI, ADA]);
			expect(engine.edit({ changeId: world.newChangeId(), author, ops: step(world, author) }).result.ok).toBe(true);
			if (random.chance(0.2)) {
				const id = `v${i}`;
				engine.recordVersion({ id, kind: random.chance(0.5) ? "named" : "auto", at: world.now });
				versions.set(id, world.copy());
			}
			if (random.chance(0.1)) {
				const { bytes, droppedVersions } = engine.trimHistory(random.int(20_000));
				for (const id of droppedVersions) versions.delete(id);
				expect(bytes).toBe(engine.historyBytes());
				check();
			}
			if (versions.size > 0 && random.chance(0.05)) {
				const id = random.pick([...versions.keys()]);
				engine.deleteVersion(id);
				versions.delete(id);
			}
			if (versions.size > 0 && random.chance(0.1)) {
				const id = random.pick([...versions.keys()]);
				const changeId = world.newChangeId();
				engine.restoreVersion({ changeId, author: OWNER, versionId: id });
				const restored = rowsOf(engine.openQuery("now", ALL));
				expect(content(restored)).toEqual(content(versions.get(id)!));
				if (random.chance(0.5)) {
					expect(engine.reverse({ changeId: world.newChangeId(), author: OWNER, target: changeId }).result.refused).toEqual([]);
					const back = rowsOf(engine.openQuery("now", ALL));
					expect(content(back)).toEqual(content(world.rows));
					world.rows = structuredClone(back) as PlainRow[];
				} else world.rows = structuredClone(restored) as PlainRow[];
			}
			// Any earlier change, whatever came after it.
			if (random.chance(0.2)) {
				const target = `chg_${1 + random.int(i + 1)}`;
				if (engine.change(target)?.revertible) engine.reverse({ changeId: world.newChangeId(), author: OWNER, target });
				world.rows = structuredClone(rowsOf(engine.openQuery("now", ALL))) as PlainRow[];
				engine.reset();
			}
			checkOrder(world.sql);
		}
		check();
	});

	/** How often it happened that there was no room, that a column went for good, and that a redo was refused for that. */
	const seen = { full: 0, recycled: 0, refused: 0, redone: 0 };
	afterAll(() => {
		if (SEEDS.length > 1) for (const [what, times] of Object.entries(seen)) expect(times, `${what} of ${JSON.stringify(seen)}`).toBeGreaterThan(0);
	});
	it.each(SEEDS)("seed %i: read as they were while columns come and go near the limit of SQL columns", (seed) => {
		onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
		const world = new World(seed);
		const { engine, random, sql } = world;
		const state = () => {
			const { revision: _, ...schema } = engine.schema;
			return { schema, rows: content(rowsOf(engine.openQuery("now", ALL))) };
		};
		type State = ReturnType<typeof state>;
		const versions = new Map<string, State>();
		const changes: string[] = [];
		const undone: { id: string; before: State; after: State }[] = [];
		/** The cells of each column when it went. */
		const removed = new Map<string, Map<string, unknown>>();
		let made = 0;
		const added = (count: number) => Array.from({ length: count }, () => ({ id: `col_x${++made}`, name: `X${made}`, type: random.pick(["text", "number"]), options: {} }) as TableColumn);
		const valueFor = (type: string) => (type === "text" ? `Text ${random.int(9)}` : random.int(1_000));
		/** False: refused, and nothing is another one now. */
		const attempt = (run: () => void): boolean => {
			const before = state();
			try {
				run();
				const { schema } = state();
				for (const { id } of before.schema.columns) {
					if (!schema.columns.some((column) => column.id === id)) removed.set(id, new Map(before.rows.map((row) => [row.id, row.cells[id]])));
				}
				return true;
			} catch (error) {
				const { message } = error as Error;
				if (/Too many deleted columns/.test(message)) seen.full++;
				else if (/removed for good/.test(message)) seen.refused++;
				else if (!/At most|at most|too old/.test(message)) throw error;
				expect(state()).toEqual(before);
				return false;
			} finally {
				engine.reset();
			}
		};
		const edit = (ops: TableOp[]) => {
			const changeId = world.newChangeId();
			if (attempt(() => {
				const { result } = engine.edit({ changeId, author: random.pick([OWNER, PI]), ops });
				if (!result.ok) throw new Error(result.message);
			})) changes.push(changeId);
		};
		const extra = () => engine.schema.columns.filter((column) => column.id.startsWith("col_x"));
		const rows = () => engine.query({ limit: 500 }).rows.map((row) => row.id);
		const actions: (() => void)[] = [
			() => {
				const columns = added(1 + random.int(12));
				edit([...columns.map((column) => ({ op: "column.add" as const, column })), { op: "cells.set", rows: random.some(rows(), 4).map((rowId) => ({ rowId, cells: Object.fromEntries(columns.map(({ id, type }) => [id, valueFor(type)])) })) }]);
			},
			...Array.from({ length: 2 }, () => () => extra().length > 0 && edit(random.some(extra(), 20).map(({ id }) => ({ op: "column.delete", columnId: id })))),
			() => {
				if (extra().length === 0) return;
				const column = random.pick(extra());
				const to = { type: column.type === "text" ? "number" : "text", options: {} } as never;
				edit([{ op: "column.convert", columnId: column.id, to, token: engine.previewColumnChange(column.id, to).token }]);
			},
			() => extra().length > 0 && edit([{ op: "cells.set", rows: random.some(rows(), 3).map((rowId) => ({ rowId, cells: Object.fromEntries(random.some(extra(), 5).map(({ id, type }) => [id, valueFor(type)])) })) }]),
			// A file, given up or not.
			() => {
				const stage = engine.stage(1);
				const columns = added(10 + random.int(20));
				const changeId = world.newChangeId();
				const done = random.chance(0.7) && attempt(() => {
					const numbers = stage.addColumns(columns);
					stage.add([new Map(numbers.map((n, i) => [n, valueFor(columns[i]!.type)]))], OWNER, world.now);
					engine.commitStage({ changeId, author: OWNER, stage, schema: columns.map((column) => ({ op: "column.add" as const, column })), result: null });
				});
				if (done) changes.push(changeId);
				else while (stage.discard());
			},
			...Array.from({ length: 3 }, () => () => {
				const last = changes.filter((id) => engine.change(id)?.revertible).slice(-3);
				if (last.length === 0) return;
				const target = random.pick(last);
				const id = world.newChangeId();
				const before = state();
				let clean = false;
				if (attempt(() => void (clean = engine.reverse({ changeId: id, author: OWNER, target }).result.refused.length === 0)) && clean) undone.push({ id, before, after: state() });
			}),
			// The undo of an undo: at once, or after other columns took the room.
			...Array.from({ length: 2 }, () => () => {
				const [last] = undone.splice(random.chance(0.5) ? undone.length - 1 : random.int(undone.length), 1);
				if (!last || !engine.change(last.id)?.revertible) return;
				const now = state();
				let refused: { message: string }[] = [];
				const done = attempt(() => void ({ refused } = engine.reverse({ changeId: world.newChangeId(), author: OWNER, target: last.id }).result));
				if (!done) return;
				if (JSON.stringify(now) === JSON.stringify(last.after)) {
					expect(refused).toEqual([]);
					expect(state()).toEqual(last.before);
				}
				// A column never comes back without its cells.
				const here = state();
				for (const { id } of here.schema.columns.filter((column) => !now.schema.columns.some((other) => other.id === column.id))) {
					seen.redone++;
					for (const row of here.rows) if (removed.get(id)!.has(row.id)) expect(row.cells[id], id).toEqual(removed.get(id)!.get(row.id));
				}
			}),
			() => {
				const id = `v${++made}`;
				engine.recordVersion({ id, kind: random.chance(0.3) ? "named" : "auto", at: world.now });
				versions.set(id, state());
			},
			() => {
				if (versions.size === 0) return;
				const id = random.pick([...versions.keys()]);
				engine.deleteVersion(id);
				versions.delete(id);
			},
			() => {
				if (versions.size === 0) return;
				const id = random.pick([...versions.keys()]);
				const changeId = world.newChangeId();
				expect(attempt(() => void engine.restoreVersion({ changeId, author: OWNER, versionId: id }))).toBe(true);
				expect(state()).toEqual(versions.get(id));
				changes.push(changeId);
			},
			() => {
				for (const id of engine.trimHistory(random.int(30_000)).droppedVersions) versions.delete(id);
			},
		];
		edit(step(world, OWNER));
		// Near the limit from the start.
		edit(added(25).map((column) => ({ op: "column.add", column })));
		edit([{ op: "rows.insert", rows: Array.from({ length: 4 }, (_, i) => ({ rowId: `row_s${i}`, cells: { col_name: `s${i}` } })), place: "start" }]);
		for (let i = 0; i < 100; i++) {
			world.now += 60_000;
			random.pick(actions)();
			checkColumns(sql);
			if (i % 4 > 0) continue;
			for (const [id, old] of versions) {
				const version = engine.openVersion(id);
				const { revision: _, ...schema } = version.schema;
				expect({ schema, rows: content(rowsOf(version.openQuery("old", ALL))) }, id).toEqual(old);
			}
			engine.reset();
		}
		seen.recycled += Number([...sql.exec("SELECT count(*) AS n FROM tbl_columns WHERE dropped = 1")][0]!.n);
	});

	function small() {
		const world = new World(3);
		const { engine } = world;
		let n = 0;
		const edit = (ops: TableOp[], changeId = `e${++n}`) => {
			expect(engine.edit({ changeId, author: OWNER, ops }).result).toMatchObject({ ok: true });
			return changeId;
		};
		edit([{ op: "rows.insert", rows: Array.from({ length: 30 }, (_, i) => ({ rowId: `row_${i}n`, cells: { col_num: i, col_name: `n${i}` } })), place: "start" }]);
		return { world, engine, edit };
	}
	it("bring back columns, types, options, and views, and an open query of one follows no edits", () => {
		const { engine, edit } = small();
		engine.recordVersion({ id: "v", kind: "named", name: "First", at: 5 });
		expect(engine.versions()).toMatchObject([{ id: "v", name: "First", kind: "named", createdAt: 5, authors: [OWNER] }]);
		expect(engine.changedSince("v")).toBe(false);
		const old = engine.schema;
		const version = engine.openVersion("v");
		const sorted = { query: { definition: { sorts: [{ columnId: "col_num", direction: "desc" as const }], filter: { columnId: "col_name", type: "text" as const, op: "contains" as const, value: "N1" } } }, windows: [{ from: 0, to: 3 }] };
		const { query, message } = version.openQuery("old", sorted);
		const { token } = engine.previewColumnChange("col_num", { type: "text", options: {} });
		edit([{ op: "column.convert", columnId: "col_num", to: { type: "text", options: {} }, token }]);
		edit([{ op: "column.delete", columnId: "col_date" }, { op: "option.delete", columnId: "col_sel", optionId: "opt_done" }, { op: "view.update", viewId: "viw_table", name: "Changed" }]);
		edit([{ op: "cells.set", rows: [{ rowId: "row_19n", cells: { col_num: "text now" } }] }, { op: "rows.delete", rowIds: ["row_18n", "row_5n"] }]);
		expect(engine.changedSince("v")).toBe(true);
		expect(version.schema).toEqual(old);
		expect(message.windows[0]!.rows.map((row) => row.cells.col_num)).toEqual([19, 18, 17]);
		const [more] = query.setWindows(message.revision, [{ from: 1, to: 5 }]);
		expect(more).toMatchObject({ t: "table.rows", windows: [{ from: 3, to: 5, rows: [{ cells: { col_num: 16 } }, { cells: { col_num: 15 } }] }] });
		expect(query.indexOf(message.revision, "row_18n")).toEqual({ rowId: "row_18n", index: 1 });
		expect(version.rowMessages(["row_18n"])[0]!.row!.cells.col_num).toBe(18);
		// Reading an old version leaves the present one alone.
		expect(engine.rowMessages(["row_18n"])[0]!.row).toBeNull();
		expect(engine.schema.views[0]!.name).toBe("Changed");
		engine.restoreVersion({ changeId: "restore", author: OWNER, versionId: "v" });
		expect({ ...engine.schema, revision: 0 }).toEqual({ ...old, revision: 0 });
		expect(engine.rowMessages(["row_19n", "row_18n"]).map((m) => m.row!.cells.col_num)).toEqual([19, 18]);
		expect(engine.reverse({ changeId: "back", author: OWNER, target: "restore" }).result.refused).toEqual([]);
		expect(engine.schema.columns.some((column) => column.id === "col_date")).toBe(false);
		expect(engine.rowMessages(["row_19n", "row_18n"]).map((m) => m.row?.cells.col_num)).toEqual(["text now", undefined]);
	});
	const names = (engine: TableEngine) => rowsOf(engine.openQuery("q", ALL)).map((row) => row.id);
	it("two rows never share a place, although a row can get one that another left", () => {
		const { world, engine, edit } = small();
		const between = (rowId: string): TableOp => ({ op: "rows.insert", rows: [{ rowId, cells: {} }], place: { after: "row_3n", before: "row_4n" } });
		edit([between("row_a")]);
		engine.recordVersion({ id: "v", kind: "named", at: 5 });
		edit([{ op: "rows.move", rowIds: ["row_a"], place: "start" }]);
		edit([between("row_b")]);
		const deletion = edit([{ op: "rows.delete", rowIds: ["row_b"] }]);
		engine.restoreVersion({ changeId: "restore", author: OWNER, versionId: "v" });
		checkOrder(world.sql);
		expect(names(engine).slice(3, 6)).toEqual(["row_3n", "row_a", "row_4n"]);
		engine.reverse({ changeId: "u", author: OWNER, target: deletion });
		expect(names(engine).slice(3, 7)).toEqual(["row_3n", "row_a", "row_b", "row_4n"]);
		edit([{ op: "rows.insert", rows: [{ rowId: "row_c", cells: {} }], place: { after: "row_a", before: null } }]);
		expect(names(engine).slice(3, 8)).toEqual(["row_3n", "row_a", "row_c", "row_b", "row_4n"]);
	});
	it("rows that left each other's places all come back to their own", () => {
		const { world, engine, edit } = small();
		const start = names(engine);
		// Back and forth, so that keys that were left are used again.
		const moves = Array.from({ length: 12 }, (_, i) => edit([{ op: "rows.move", rowIds: [`row_${i % 4}n`, `row_${(i * 5) % 7}n`], place: { after: `row_${10 + (i % 3)}n`, before: null } }]));
		for (const target of moves.toReversed()) {
			engine.reverse({ changeId: `u_${target}`, author: OWNER, target });
			checkOrder(world.sql);
		}
		expect(names(engine)).toEqual(start);
	});
	it("rows that share a place already are told apart as soon as one goes next to them", () => {
		for (const [place, wanted] of [
			[{ after: "row_3n", before: null }, ["row_2n", "row_3n", "row_new", "row_4n", "row_5n", "row_6n"]],
			[{ after: null, before: "row_4n" }, ["row_2n", "row_3n", "row_new", "row_4n", "row_5n", "row_6n"]],
			[{ after: "row_5n", before: null }, ["row_2n", "row_3n", "row_4n", "row_5n", "row_new", "row_6n"]],
		] as const) {
			for (const op of ["insert", "move"]) {
				const { world, engine, edit } = small();
				edit([{ op: "rows.insert", rows: [{ rowId: "row_new", cells: {} }], place: "start" }]);
				world.sql.exec("UPDATE tbl_rows SET ord = (SELECT ord FROM tbl_rows WHERE rid = 'row_3n') WHERE rid IN ('row_4n', 'row_5n')");
				const before = names(engine);
				const change = op === "move" ? edit([{ op: "rows.move", rowIds: ["row_new"], place }]) : edit([{ op: "rows.insert", rows: [{ rowId: "row_other", cells: {} }], place }]);
				expect(names(engine).filter((id) => id !== (op === "move" ? "" : "row_new")).slice(2, 8).map((id) => id.replace("other", "new"))).toEqual(wanted);
				expect(engine.reverse({ changeId: "u", author: OWNER, target: change }).result.refused).toEqual([]);
				expect(names(engine)).toEqual(before);
			}
		}
		// The next row takes the place of one that moves along, and shares its own.
		const { world, engine, edit } = small();
		world.sql.exec("UPDATE tbl_rows SET ord = (SELECT ord FROM tbl_rows WHERE rid = 'row_3n') WHERE rid IN ('row_4n', 'row_5n')");
		edit([{ op: "rows.move", rowIds: ["row_5n", "row_20n"], place: { after: "row_5n", before: null } }]);
		expect(names(engine).slice(2, 8)).toEqual(["row_2n", "row_3n", "row_4n", "row_5n", "row_20n", "row_6n"]);
		checkOrder(world.sql);
	});
	it("a trimmed change cannot be taken back; rows nothing can bring back are purged with their pages", () => {
		const { engine, edit } = small();
		engine.pageChanged({ rowId: "row_1n", hasPage: true, author: OWNER });
		expect(engine.rowMessages(["row_1n"])[0]!.row!.hasPage).toBe(true);
		const deletion = edit([{ op: "rows.delete", rowIds: ["row_1n", "row_2n"] }]);
		edit([{ op: "cells.set", rows: [{ rowId: "row_3n", cells: { col_num: 100 } }] }]);
		const result = engine.trimHistory(0);
		expect(result.expired).toContain(deletion);
		expect(engine.purgedOf(["row_1n", "row_2n", "row_3n"])).toEqual(["row_1n", "row_2n"]);
		expect(engine.change(deletion)!.revertible).toBe(false);
		expect(() => engine.reverse({ changeId: "u", author: OWNER, target: deletion })).toThrow("too old");
	});
});

it("a rolled back transaction of the host ends the open queries and forgets what was in memory", () => {
	const world = new World(1);
	const { engine, sql } = world;
	const { query } = engine.openQuery("q", ALL);
	expect(() => sql.transaction(() => {
		engine.edit({ changeId: "c", author: OWNER, ops: [{ op: "rows.insert", rows: [{ rowId: "row_1", cells: {} }], place: "start" }] });
		throw new Error("host");
	})).toThrow("host");
	engine.reset();
	expect(engine.rowCount).toBe(0);
	const lost: LiveQuery = query;
	expect(lost.setWindows("any", [])).toEqual([{ t: "table.lost", q: "q" }]);
});
it("counts rows rightly when the first change after opening deletes some", () => {
	const world = new World(1);
	world.engine.edit({ changeId: "c", author: OWNER, ops: [{ op: "rows.insert", rows: Array.from({ length: 5 }, (_, i) => ({ rowId: `row_${i}`, cells: {} })), place: "start" }] });
	const again = new TableEngine(world.sql);
	again.edit({ changeId: "d", author: OWNER, ops: [{ op: "rows.delete", rowIds: ["row_1", "row_2"] }] });
	expect(again.rowCount).toBe(3);
	expect(rowsOf(again.openQuery("q", ALL)).map((row) => row.id)).toEqual(["row_0", "row_3", "row_4"]);
});
