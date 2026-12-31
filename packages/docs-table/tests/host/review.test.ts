import { presentProposal, type ProposalDecision, type ProposalRef } from "@pika/documents";
import { unpackPlaces } from "@pika/documents/authority";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { shownValue, tableType } from "../../src/index.ts";
import { ada, COUNT, ID, names, opened, pass, rowId, type Setup, set, setup } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(count = 20) {
	made = await setup(count);
	const { session, table } = await made.open();
	const query = await opened(table);
	const server = made.tables.table(ID);
	server.execute({ type: "agent.writes", mode: "review" });
	const by = { agent: ada, turnId: "t", changeId: "chg_table_review" };
	const get = () => {
		const [entry] = [...server.proposalEntries()];
		if (!entry?.patch) throw new Error("missing proposal");
		return { ref: { id: entry.edit.id, revision: entry.edit.revision }, parts: unpackPlaces(entry.patch) };
	};
	const decide = (ref: ProposalRef, accept = true) =>
		server.execute({ type: accept ? "proposal.accept" : "proposal.reject", items: [ref] }) as unknown as ProposalDecision;
	return { session, query, table, server, by, get, decide };
}
const edit = (i: number, before = "n" + i, after = "new" + i) => ({ update: rowId(i), expected: { Name: before }, cells: { Name: after } });
it("distinguishes the opening set of cards from later edits and rejected proposals", async () => {
	const { server, session, by, get, decide } = await start();
	server.editRows({ ...by, request: { edits: [edit(1)] } });
	const during = (await made!.open()).session;
	expect(session.openedWithCards).toBe(false);
	expect(during.openedWithCards).toBe(true);
	decide(get().ref, false);
	const after = (await made!.open()).session;
	expect(during.openedWithCards).toBe(true);
	expect(after.openedWithCards).toBe(false);
	expect(after.review!.entries.get()[0]?.edit.status).toBe("rejected");
});

it("names the records and original total in each decision and undoes each choice separately", async () => {
	const { server, session, by, get, decide, query } = await start();
	query.setWindow(0, 20);
	server.runScript(by, (t) => {
		t.patch([{ where: "all", set: { Name: "studio" } }]);
		return { output: "yes" };
	});
	const choose = (count: number) => {
		const { ref, parts } = get();
		const selected = parts.slice(0, count);
		const result = decide({ ...ref, places: selected.map((p) => p.key) });
		const entry = server.changes().find((c) => c.id === result.decided[0])!;
		expect(entry.revertible).toBe(true);
		return { id: entry.id, summary: entry.summary, rows: selected.map((p) => p.label.replace(/^Name · /, "")) };
	};
	const one = choose(1), ten = choose(10), final = choose(9);
	expect(one.summary).toBe(`Accepted 1 of 20 places from ${ada.name}: ${one.rows[0]} · Name`);
	expect(ten.summary).toBe(`Accepted 10 of 20 places from ${ada.name}: ${ten.rows[0]}, ${ten.rows[1]} and 8 more`);
	expect(final.summary).toContain("Accepted 9 of 20 places");
	expect(new Set([one.id, ten.id, final.id]).size).toBe(3);
	await pass(1000);
	const undo = session.revertChange(ten.id);
	await pass(1000);
	expect(await undo).toMatchObject({ ok: true });
	for (const original of [...one.rows, ...ten.rows, ...final.rows]) {
		const i = Number(original.slice(1));
		expect(names(query, i, i + 1)).toEqual([ten.rows.includes(original) ? original : "studio"]);
	}
});

it("rolls a patch back, sends one card, skips only the stale cell and reverses only what was accepted", async () => {
	const { session, query, server, by, get, decide, table } = await start();
	const revision = server.reads.revision;
	expect(
		server.runScript(by, (t) => {
			t.patch([{ where: "all", set: { Name: "studio" } }]);
			expect(t.query({ filter: { column: "Name", op: "is", value: "studio" } }).total).toBe(20);
			return { output: "yes" };
		}),
	).toMatchObject({ ok: true, proposed: true, revision });
	expect(server.reads.revision).toBe(revision);
	expect(server.changes()).toHaveLength(0);
	expect(
		server.runScript(by, () => {
			throw Error("replay");
		}),
	).toMatchObject({ proposed: true, repeated: true, output: "yes" });
	await pass(1000);
	expect(session.review!.entries.get()).toHaveLength(1);
	expect(names(query, 1, 3)).toEqual(["n1", "n2"]);
	const card = () => presentProposal(session.doc, tableType, session.review!.entries.get()[0]!, (parts) => tableType.inspectCells(session, parts));
	expect(card().parts?.some((part) => part.why)).toBe(false);
	const { ref, parts } = get();
	expect(parts).toHaveLength(20);
	const read = (agent: typeof ada) => server.readForAgent(agent, (rows, skipped) => ({
		name: rows.row({ row: rowId(1) }).row.cells.Name, skipped, revision: rows.revision,
	}));
	expect(read(ada)).toEqual({ name: "studio", skipped: 0, revision });
	expect(read({ ...ada, sessionId: "another" })).toEqual({ name: "n1", skipped: 0, revision });
	table.edit(set(rowId(1), "owner"));
	await pass(1000);
	expect(card().parts?.filter((part) => part.why)).toMatchObject([{ current: { text: "owner" }, after: { text: "studio" } }]);
	expect(read(ada)).toMatchObject({ name: "owner", skipped: 1 });
	expect(server.proposalForRead(ref.id).places.find((p) => p.why)).toMatchObject({ why: expect.stringContaining("cell changed"), current: { text: "owner" } });
	const result = decide(ref);
	expect(result.places?.[0]?.count).toBe(19);
	expect(server.changes()[0]?.summary).toContain("Accepted 19 of 20 places from " + ada.name);
	expect(result.left[0]?.why).toContain("1 place");
	expect(get().parts).toHaveLength(1);
	expect(decide(ref).decided).toHaveLength(0);
	await pass(1000);
	expect(card()).toMatchObject({state: "outdated", current: {text: "owner"}, after: {text: "studio"}});
	expect(names(query, 1, 3)).toEqual(["owner", "studio"]);
	const reverting = session.revertChange(result.decided[0]!);
	await pass(1000);
	expect(await reverting).toMatchObject({ ok: true });
	expect(names(query, 1, 3)).toEqual(["owner", "n2"]);
	expect(decide(get().ref, false).decided).toHaveLength(1);
});
it("keeps generated ids of new rows, pages, views and columns across independent decisions", async () => {
	const { server, by, get, decide } = await start();
	const before = server.reads.schema;
	let row = "",
		column = "",
		view = "";
	const result = server.runScript(by, (t) => {
		const created = t.editSchema([
			{ op: "add_column", type: "text", name: "Edition" },
			{ op: "add_view", type: "table", name: "Books" },
		]);
		column = created[0]!.id;
		view = created[1]!.id;
		row = t.editRows([{ insert: { Name: "Red", Edition: "First" }, page: "The first page" }]).rows[0]!.row;
		return { output: "ok" };
	});
	expect(result).toMatchObject({ ok: true, proposed: true });
	expect(server.reads.schema).toEqual(before);
	expect(server.reads.rowCount).toBe(20);
	const { ref } = get();
	expect(decide({ ...ref, places: ["row:" + row] }).decided).toHaveLength(0);
	expect(decide({ ...ref, places: ["column:" + column] }).decided).toHaveLength(1);
	expect(server.reads.schema.columns.at(-1)?.id).toBe(column);
	expect(decide(get().ref).left).toHaveLength(0);
	expect(server.reads.schema.views.at(-1)?.id).toBe(view);
	expect(server.reads.row({ row }).page?.content).toContain("first page");
	expect(server.reads.rowCount).toBe(21);
});
it("revises the same draft without applying native writes or leaking a dry run", async () => {
	const { server, by, get, decide } = await start();
	server.editRows({ ...by, request: { edits: [edit(1)] } });
	const first = get();
	expect(
		server.runScript({ ...by, changeId: "chg_dry", dryRun: true }, (t) => {
			t.editRows([edit(1, "new1", "dry")]);
			return { output: "ok" };
		}),
	).toMatchObject({ ok: true });
	expect(get()).toEqual(first);
	server.editRows({ ...by, changeId: "second", request: { edits: [edit(1, "new1", "final")] } });
	expect(get().ref).toEqual({ ...first.ref, revision: 2 });
	expect(get().parts[0]).toMatchObject({ before: { text: "n1" }, after: { text: "final" } });
	expect(decide(first.ref).decided).toHaveLength(0);
	server.execute({ type: "agent.writes", mode: "direct" });
	expect(server.editRows({ ...by, request: { edits: [edit(1)] } })).toMatchObject({ proposed: true });
	expect(server.changes()).toHaveLength(0);
});

it("leaves cells that need a new option pending until that option exists", async () => {
	const { server, by, get, decide } = await start();
	server.execute({ type: "agent.writes", mode: "direct" });
	server.editSchema({ ...by, changeId: "add_color", edits: [{ op: "add_column", name: "Color", type: "select", options: ["Green"] }] });
	server.execute({ type: "agent.writes", mode: "review" });
	server.runScript(by, (t) => {
		t.editSchema([{ op: "add_options", column: "Color", options: ["Blue"] }]);
		t.editRows([{ update: rowId(2), expected: { Color: null }, cells: { Color: "Blue" } }]);
		return { output: "new option" };
	});
	const { parts, ref } = get();
	const key = parts.find((x) => x.key.startsWith("cell:"))!.key;
	expect(decide({ ...ref, places: [key] }).left[0]?.why).toContain("options");
	expect(decide(ref).left).toHaveLength(0);
	expect(server.reads.row({ row: rowId(2) }).row.cells.Color).toBe("Blue");
});
it("a read keeps an earlier draft and restoring the live value withdraws it", async () => {
	const { server, by, get } = await start();
	server.editRows({ ...by, request: { edits: [edit(1)] } });
	const earlier = get();
	server.runScript({ ...by, changeId: "read_later" }, (t) => ({ output: String(t.row({ row: rowId(1) }).row.cells.Name) }));
	expect(get()).toEqual(earlier);
	server.editRows({ ...by, changeId: "cancel_value", request: { edits: [edit(1, "new1", "n1")] } });
	expect([...server.proposalEntries()]).toHaveLength(0);
});

it("rechecks a row page separately from its cells and keeps page writes private until acceptance", async () => {
	const { server, by, get, decide } = await start();
	const row = rowId(1);
	const append = (text: string) => ({ page: row, ops: [{ op: "insert", at: "end", content: text }] });
	expect(server.editRows({ ...by, request: { edits: [append("draft words"), edit(1)] } })).toMatchObject({ ok: true });
	expect(server.reads.row({ row }).page?.content).toBeUndefined();
	expect(get().parts).toHaveLength(2);
	server.execute({ type: "agent.writes", mode: "direct" });
	expect(server.editRows({ ...by, changeId: "new_page", request: { edits: [append("new words")] } })).toMatchObject({ ok: true });
	expect(decide(get().ref).left).toHaveLength(1);
	expect(get().parts[0]?.key).toBe("page:" + row);
	const value = server.reads.row({ row });
	expect(value.page?.content).toContain("new words");
	expect(value.page?.content).not.toContain("draft words");
	expect(value.row.cells.Name).toBe("new1");
});
it("does not reuse a physical column when a proposal converts one column and adds another", async () => {
	const { server, by, get, decide } = await start();
	const row = rowId(2);
	const before = server.reads.row({ row }).row.cells.Count;
	expect(
		server.runScript(by, (t) => {
			t.editSchema([
				{ op: "convert_column", column: "Count", type: "text" },
				{ op: "add_column", name: "Extra", type: "number" },
			]);
			t.editRows([{ update: row, cells: { Extra: 10 }, expected: { Extra: null } }]);
			return { output: "ok" };
		}),
	).toMatchObject({ ok: true, proposed: true });
	expect(decide(get().ref).left).toHaveLength(0);
	const now = server.reads.row({ row }).row.cells;
	expect(now.Extra).toBe(10);
	expect(typeof before).toBe("number");
	expect(typeof now.Count).toBe("string");
});

it("keeps 200 cards across a reload and refuses the next without changing the live table", async () => {
	const { server, by } = await start(201);
	const propose = (index: number) =>
		server.editRows({
			...by,
			agent: { ...by.agent, sessionId: "session_" + index },
			changeId: "proposal_call_" + index,
			request: { edits: [edit(index)] },
		});
	for (let i = 0; i < 200; ++i) expect(propose(i).ok).toBe(true);
	expect(() => propose(200)).toThrow(/too many open proposals/i);
	made!.tables.hibernate(ID);
	const reopened = made!.tables.table(ID);
	expect([...reopened.proposalEntries()]).toHaveLength(200);
	expect(reopened.reads.row({ row: rowId(0) }).row.cells.Name).toBe("n0");
	expect(reopened.changes()).toHaveLength(0);
});

it("filters by the ids of proposed rows outside the loaded window without modifying a saved view", async () => {
	const { server, table, by, query } = await start(600);
	const views = server.reads.schema.views;
	server.editRows({ ...by, request: { edits: [edit(0), edit(595)] } });
	const changed = await opened(table, { viewId: "viw_all", reviewRows: [rowId(595), rowId(0)] });
	expect(names(changed, 0, 2)).toEqual(["n0", "n595"]);
	expect(changed.state.get().total).toBe(2);
	expect(query.state.get().total).toBe(600);
	expect(server.reads.schema.views).toEqual(views);
});

it("follows on the card what an edit that expects a value leaves in the cell, also while it waits and when it is refused", async () => {
	const { session, table, server, by, get, decide } = await start();
	server.editRows({ ...by, request: { edits: [edit(1)] } });
	await pass(1000);
	const card = () => presentProposal(session.doc, tableType, session.review!.entries.get()[0]!, (parts) => tableType.inspectCells(session, parts));
	const expecting = (value: string, expected: string) => table.edit([{ op: "cells.set", rows: [{ rowId: rowId(1), cells: { col_name: value }, expected: { col_name: expected } }] }]);
	const stale = (text: string) => ({ state: "outdated", current: { text } });
	expect(card().state).toBe("open");
	table.edit(set(rowId(1), "Mine"));
	expect(card()).toMatchObject(stale("Mine"));
	await pass(1000);
	expect(card()).toMatchObject(stale("Mine"));
	// Refused: the cell holds something newer, which the card shows and not the value that was never stored.
	server.edit({ changeId: "chg_newer", ops: set(rowId(1), "Newer") });
	const refused = expecting("n1", "Mine").result;
	await pass(1000);
	expect(await refused).toMatchObject({ ok: false });
	expect(card()).toMatchObject(stale("Newer"));
	// Taken back to what the agent had seen: the proposal fits again, on the card and on the server.
	expecting("n1", "Newer");
	await pass(1000);
	expect(card().state).toBe("open");
	expect(decide(get().ref).left).toEqual([]);
	await pass(1000);
	expect(server.reads.row({ row: rowId(1) }).row.cells.Name).toBe("new1");
});

it("shows an edit outside the title before a proposed row deletion can be accepted", async () => {
	const { session, server, by, table, get, decide } = await start();
	server.editRows({ ...by, request: { edits: [{ delete: rowId(1), expected: { Name: "n1" } }] } });
	await pass(1000);
	const read = () => presentProposal(session.doc, tableType, session.review!.entries.get()[0]!, (parts) => tableType.inspectCells(session, parts));
	expect(read()).toMatchObject({ kind: "deleted", state: "open" });
	table.edit([{ op: "cells.set", rows: [{ rowId: rowId(1), cells: { [COUNT]: 0.42 } }] }]);
	await pass(1000);
	expect(read()).toMatchObject({ state: "outdated", current: { text: expect.stringContaining("Count") } });
	expect(decide(get().ref).decided).toEqual([]);
	expect(server.reads.row({ row: rowId(1) }).row.cells.Name).toBe("n1");
});

it.each([
	["loaded", true, "multi_select"],
	["not loaded", false, "multi_select"],
	["loaded", true, "date"],
	["not loaded", false, "date"],
] as const)("goes on reading the cards while and after a column is converted, with rows that are %s (%s, to %s)", async (_name, isLoaded, type) => {
	made = await setup(20);
	const server = made.tables.table(ID);
	server.edit({ changeId: "chg_note", ops: [{ op: "column.add", column: { id: "col_note", name: "Note", type: "text", options: {} } }] as never });
	server.edit({ changeId: "chg_words", ops: [...set(rowId(1), "some words", "col_note"), ...set(rowId(2), "[other", "col_note")] });
	const { session, table } = await made.open();
	if (isLoaded) await opened(table);
	session.anchors!.formatWith!(shownValue);
	server.execute({ type: "agent.writes", mode: "review" });
	const by = { agent: ada, turnId: "t" };
	server.editRows({ ...by, changeId: "chg_cell", request: { edits: [{ update: rowId(1), expected: { Note: "some words" }, cells: { Note: "better" } }] } });
	server.editRows({ ...by, changeId: "chg_row", request: { edits: [{ delete: rowId(2), expected: { Name: "n2" } }] } });
	await pass(1000);
	const read = () => session.review!.entries.get().map((entry) => presentProposal(session.doc, tableType, entry, (parts) => tableType.inspectCells(session, parts)));
	expect(read().map(({ state }) => state)).toEqual(["open", "open"]);
	await pass(1000);
	const failures: string[] = [];
	const look = () => {
		try {
			read();
		} catch (error) {
			failures.push(String(error));
		}
	};
	// As the web app, on every sign of a change.
	const stops = [table.schema.subscribe(look), session.anchors!.subscribe(look)];
	const to = { type, options: type === "multi_select" ? { options: [] } : {} } as never;
	const token = server.reads.previewColumnChange("col_note", to).token;
	server.edit({ changeId: "chg_convert", ops: [{ op: "column.convert", columnId: "col_note", to, token }] });
	await pass(2000);
	look();
	for (const stop of stops) stop();
	expect(failures).toEqual([]);
	expect(table.schema.get()!.columns.find(({ id }) => id === "col_note")!.type).toBe(type);
	expect(read().map(({ state }) => state)).toEqual(["outdated", "outdated"]);
});

it("counts the open proposals through folding, partial decisions, withdrawal, undo, and restoring a version", async () => {
	const { session, server, by, decide } = await start();
	const script = (changeId: string, edits: ReturnType<typeof edit>[], dryRun = false) =>
		server.runScript({ ...by, changeId, dryRun }, (t) => {
			t.editRows(edits);
			return { output: "ok" };
		});
	const refs = () => [...server.proposalEntries()].filter((e) => e.edit.status === "open").map(({ edit: { id, revision } }) => ({ id, revision }));
	/** On the server, and as an open window hears it. */
	const expectCount = async (count: number) => {
		await pass(1000);
		expect(refs()).toHaveLength(count);
		expect([server.summary().openProposals, session.summary.get()?.openProposals]).toEqual([count, count]);
	};
	await expectCount(0);
	server.execute({ type: "version.create", versionId: "ver_named", name: "Before" });
	script("chg_one", [edit(1)]);
	script("chg_two", [edit(2), edit(3)]);
	await expectCount(2);
	script("chg_dry", [edit(4)], true);
	await expectCount(2);
	// One script over places of both cards leaves one card.
	script("chg_both", [edit(1, "new1", "a"), edit(2, "new2", "b")]);
	await expectCount(1);
	script("chg_other", [edit(5)]);
	await expectCount(2);
	// The first card stays with the rest of its places.
	const [first, second] = refs();
	const [{ patch } = { patch: undefined }] = [...server.proposalEntries()];
	const [place] = unpackPlaces(patch!);
	expect(decide({ ...first!, places: [place!.key] }).decided).toHaveLength(1);
	await expectCount(2);
	expect(decide(refs()[0]!).left).toHaveLength(0);
	await expectCount(1);
	decide(second!, false);
	await expectCount(0);
	server.execute({ type: "proposal.reopen", item: { id: second!.id, revision: second!.revision + 1 } });
	await expectCount(1);
	server.execute({ type: "version.restore", versionId: "ver_named", newVersionId: "ver_back" });
	await expectCount(1);
	// Proposing the live value again withdraws the card.
	script("chg_back", [edit(5, "new5", "n5")]);
	await expectCount(0);
});
