/** Tables as owners and agents reach them through the Worker, in real Durable Objects. */
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { DocumentSession, DocumentSummary } from "@pika/documents";
import { cellAnchor, type CellValue, type RowId, type TableOp, type TableQuery, type TableSession } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { ada, agent, bob, call, evict, newTenant, objectOf, open, ownerOf, until } from "./people.ts";

interface ScriptReply {
	status: string;
	changeId?: string;
	seen?: number;
	result: { value: unknown; timeZone: string; replies: number; inserted: number; changedRows: number };
	pictures: unknown[];
	error?: string;
	message?: string;
	details?: { conflicts?: { current: unknown }[] };
}
interface Read {
	summary: DocumentSummary;
	content: string;
	next?: string;
	seen?: number;
	help: string;
	error?: string;
	message?: string;
}

const newTable = (uid: string, title = "Tasks") => ownerOf(uid).create({ type: "table", title, idempotencyKey: crypto.randomUUID() });
const script = (uid: string, id: string, text: string, more: object = {}, who = ada) =>
	agent<ScriptReply>(uid, who, `/documents/${id}/script`, { script: text, turnId: "turn-1", requestId: crypto.randomUUID(), ...more });
const read = async (uid: string, id: string, more: object = {}) => (await agent<Read>(uid, ada, `/documents/${id}/read`, { scripts: true, ...more })).body;

async function openTable(uid: string, id: string): Promise<{ session: DocumentSession; table: TableSession }> {
	const session = await open(ownerOf(uid), id);
	const table = session.table!;
	await until(() => table.schema.get() !== undefined, "the schema");
	return { session, table };
}
const primary = (table: TableSession) => table.schema.get()!.primaryColumnId;
const set = (table: TableSession, rowId: RowId, value: CellValue): TableOp[] => [{ op: "cells.set", rows: [{ rowId, cells: { [primary(table)]: value } }] }];
function insert(table: TableSession, ...names: string[]): RowId[] {
	const rows = names.map((name) => ({ rowId: `row_${name}`, cells: { [primary(table)]: name } }));
	table.edit([{ op: "rows.insert", rows, place: { after: null, before: null } }]);
	return rows.map((row) => row.rowId);
}
function watch(table: TableSession): { query: TableQuery; names: () => unknown[] } {
	const query = table.openQuery({ definition: {} });
	query.setWindow(0, 50);
	return { query, names: () => Array.from({ length: query.state.get().total }, (_, i) => query.rows.get().at(i)?.cells[primary(table)]) };
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

describe("creating a table", () => {
	it("gives an owner and an agent the same kind of table, and lists it", async () => {
		const uid = newTenant();
		const mine = await newTable(uid);
		const made = await agent<{ summary: DocumentSummary; help: string; seen: number }>(uid, ada, "/documents", { type: "table", title: "Made", scripts: true, idempotencyKey: "k" });
		expect(made).toMatchObject({ status: 201, body: { seen: 1, summary: { type: "table", lastAgent: { name: "Ada" } } } });
		expect(made.body.help).toContain("TABLE.");
		expect((await ownerOf(uid).list()).items.map((item) => item.id).sort()).toEqual([mine.id, made.body.summary.id].sort());
		expect(await read(uid, made.body.summary.id)).toMatchObject({ seen: 1, content: expect.stringContaining("There are no rows.") });
	});

	it("refuses a source before anything is stored", async () => {
		const uid = newTenant();
		const input = { type: "table", title: "T", idempotencyKey: "k" };
		await expect(ownerOf(uid).create({ ...input, source: "a,b" })).rejects.toMatchObject({ code: "invalid_operation" });
		expect((await ownerOf(uid).create(input)).type).toBe("table");
	});
});

describe("editing a table together", () => {
	it("brings the edits of two clients and an agent to everybody, and the agent's can be kept or reverted", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const [a, b] = [await openTable(uid, id), await openTable(uid, id)];
		const [first, second] = [watch(a.table), watch(b.table)];
		const [one] = insert(a.table, "one", "two");
		await a.session.flush();
		b.table.edit(set(b.table, one!, "ONE"));
		const answer = await script(uid, id, 'doc.insert([{Name:"three"},{Name:"four"}]); return doc.rows.take(9).length', { summary: "Adds two" });
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(answer.body).toMatchObject({ status: "applied", pictures: [], result: { inserted: 2 } });
		for (const { names } of [first, second]) await until(() => same(names(), ["ONE", "two", "three", "four"]), "the same rows everywhere");
		await until(() => a.session.changes.get().length === 1, "the change");
		expect(a.session.changes.get()).toMatchObject([{ summary: "Adds two", status: "pending", author: { agent: { name: "Ada", nodeId: "node_1" } } }]);
		expect(await a.session.revertChange(answer.body.changeId!)).toEqual({ ok: true, kept: { rows: 0, cells: 0, pages: 0, other: 0 } });
		for (const { names } of [first, second]) await until(() => same(names(), ["ONE", "two"]), "the rows without the agent's");

		const kept = await script(uid, id, 'doc.insert({Name:"five"})', {}, bob);
		await until(() => a.session.changes.get().length === 2, "the second change");
		a.session.keepChange(kept.body.changeId!);
		await a.session.flush();
		await until(() => b.session.changes.get()[1]?.status === "kept", "the kept change");
		await until(() => same(first.names(), ["ONE", "two", "five"]), "the kept row");
	});

	it("restores a version, and shows an old one", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const { session, table } = await openTable(uid, id);
		const { names } = watch(table);
		insert(table, "one", "two");
		await session.flush();
		const version = await session.createVersion("Before");
		await script(uid, id, 'doc.rows("all").set({Name:"gone"})', { seen: (await read(uid, id)).seen });
		await until(() => same(names(), ["gone", "gone"]), "the edit");
		const old = await session.openVersion(version.id);
		await until(() => old.table?.schema.get() !== undefined, "the old schema");
		const before = watch(old.table!);
		await until(() => same(before.names(), ["one", "two"]), "the old rows");
		old.close();
		await session.restoreVersion(version.id);
		await until(() => same(names(), ["one", "two"]), "the restored rows");
	});

	it("shows a comment on a cell to the agent, with its present value, and takes the reply of a script", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const { session, table } = await openTable(uid, id);
		const [one] = insert(table, "one");
		const thread = session.createThread(cellAnchor(one!, primary(table), { quote: "one", label: "Name" }), "Why?");
		await session.flush();
		const batch = await session.sendThreads({ threadIds: [thread.id], to: { ...ada, nodeId: "node_1" } });
		table.edit(set(table, one!, "ONE"));
		await session.flush();
		const seen = await agent(uid, ada, `/documents/${id}/comments`, { batchId: batch.id });
		expect(seen.body).toMatchObject({ threads: [{ detached: false, address: `row:${one}/${primary(table)}`, current: "ONE", quote: "one", messages: [{ text: "Why?" }] }] });
		const replied = await script(uid, id, 'for (const c of doc.comments) c.reply("Because")');
		expect(replied.body).toMatchObject({ status: "applied", result: { replies: 1 } });
		await until(() => session.threads.get()[0]?.messages.length === 2, "the reply");
		expect((await agent(uid, ada, `/documents/${id}/reply`, { threadId: thread.id, text: "Really", requestId: "r" })).status).toBe(200);
		await until(() => session.threads.get()[0]?.messages.length === 3, "the second reply");
	});
});

describe("scripts on a table", () => {
	it("saves a script for review across eviction and accepts only cells that still match", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const { session, table } = await openTable(uid, id);
		const [one] = insert(table, "one", "two");
		await session.flush();
		await session.review!.setMode("review");
		const answer = await script(uid, id, 'doc.rows("all").set({Name:"edited"})', { seen: (await read(uid, id)).seen });
		expect(answer.body).toMatchObject({ status: "proposed", proposals: [{ revision: 1 }] });
		await until(() => session.review!.entries.get().length === 1, "one proposal");
		expect(session.changes.get()).toHaveLength(0);
		const draft = await read(uid, id);
		expect(draft.help).toContain("Review mode");
		expect(draft.content).toContain("edited");
		const proposalId = session.review!.entries.get()[0]!.edit.id;
		expect((await read(uid, id, { proposal: proposalId })).content).toContain("Proposal by Ada");
		await evict(uid, id);
		const again = await openTable(uid, id);
		const { names } = watch(again.table);
		await until(() => same(names(), ["one", "two"]), "original rows");
		await until(() => again.session.review!.entries.get().length === 1, "saved draft");
		again.table.edit(set(again.table, one!, "mine"));
		await again.session.flush();
		const { id: proposal, revision } = again.session.review!.entries.get()[0]!.edit;
		const result = await again.session.review!.decide("accept", [{ id: proposal, revision }]);
		expect(result.left).toHaveLength(1);
		expect(result.decided).toHaveLength(1);
		await until(() => same(names(), ["mine", "edited"]), "matching cells only");
		await again.session.revertChange(result.decided[0]!);
		await until(() => same(names(), ["mine", "two"]), "only accepted cells reverted");
	});
	it("answer the same when repeated, store nothing in a dry run, and are refused with the present value", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const { session, table } = await openTable(uid, id);
		const [one] = insert(table, "one");
		await session.flush();
		const { seen } = await read(uid, id);
		const dry = await script(uid, id, 'doc.insert({Name:"x"}); return doc.rows.take(9).length', { dryRun: true });
		expect(dry.body).toMatchObject({ status: "preview", result: { value: 2 } });
		expect((await read(uid, id)).seen).toBe(seen);

		table.edit(set(table, one!, "ONE"));
		await session.flush();
		const refused = await script(uid, id, 'doc.rows("all").set({Name:"mine"})', { seen });
		expect(refused).toMatchObject({ status: 409, body: { error: "conflict", message: expect.stringContaining("Line 1"), details: { conflicts: [{ current: "ONE" }] } } });

		const text = 'doc.insert({Name:"two"}); return "done"';
		const [first, again] = [await script(uid, id, text), await script(uid, id, text)];
		expect(first.body.status).toBe("applied");
		expect(again.body).toMatchObject({ status: "replayed", changeId: first.body.changeId, result: { value: "done" } });
		expect(table.schema.get()!.columns).toHaveLength(1);
		expect((await read(uid, id)).content).toContain("Rows 1 to 2 of 2:");
	});

	it("import CSV text", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const answer = await script(uid, id, 'doc.importCsv(data.csv,{types:{SKU:"text",Qty:"number"}}); return doc.rows.summarize({sum:"Qty"})', { data: { csv: "SKU,Qty\n007,3\n008,4\n" } });
		expect(answer.body, JSON.stringify(answer.body)).toMatchObject({ status: "applied", result: { inserted: 2, value: { sum: 7 } } });
		expect((await read(uid, id)).content).toContain('{"SKU":"007","Qty":3}');
	});

	it("fail when the document was trashed or permanently deleted while they were prepared", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		await ownerOf(uid).delete(id);
		expect((await script(uid, id, "return 1")).status).toBe(410);
		expect((await call(uid, "owner", `/documents/${id}?permanent=1`, { method: "DELETE" })).status).toBe(204);
		expect((await script(uid, id, "return 1")).status).toBe(404);
	});
});

describe("reading a table as an agent", () => {
	it("goes through columns, views, and rows in parts that fit, with the revision of the first part", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		await script(uid, id, 'doc.addColumn({name:"Größe",type:"select",options:Array.from({length:80},(_,i)=>"Option Ü"+i)}); doc.insert(Array.from({length:700},(_,i)=>({Name:"Zeile ü"+i})))');
		for (const maxBytes of [1_024, 5_000, 100_000]) {
			const parts: Read[] = [];
			const revision = (await read(uid, id)).seen!;
			for (let cursor: string | undefined; ; ) {
				const part = await read(uid, id, { maxBytes, ...(cursor && { cursor }) });
				expect(part.error, part.message).toBeUndefined();
				parts.push(part);
				expect(new TextEncoder().encode(part.content).byteLength).toBeLessThanOrEqual(maxBytes);
				// A change of somebody else after the first part.
				if (parts.length === 1) await script(uid, id, `doc.addView({name:"V${maxBytes}"})`);
				cursor = part.next;
				if (!cursor || parts.length > 200) break;
				if (cursor.startsWith("head.")) cursor = (await read(uid, id, { maxBytes })).next!;
			}
			expect(new Set(parts.filter((part) => part.next?.startsWith("rows.") || !part.next).map((part) => part.seen)).size).toBeLessThanOrEqual(2);
			expect(parts[0]!.seen).toBe(revision);
			const rows = parts.flatMap((part) => part.content.match(/^row:\S+ .*$/gm) ?? []);
			expect(new Set(rows).size).toBe(700);
			expect(rows).toHaveLength(700);
		}
	});

	it("shows a row, a cell, and a column by address, and cuts nothing there", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const { session, table } = await openTable(uid, id);
		const long = "ü".repeat(3_000);
		const [row] = insert(table, "one");
		table.edit(set(table, row!, long));
		await session.flush();
		const all = await read(uid, id);
		expect(all.content).toContain("…");
		expect(all.content).not.toContain(long);
		const whole = async (address: string) => {
			let text = "";
			for (let cursor: string | undefined; ; ) {
				const part = await read(uid, id, { address, maxBytes: 1_025, ...(cursor && { cursor }) });
				expect(part.error, part.message).toBeUndefined();
				expect(part).not.toHaveProperty("seen");
				text += part.content;
				cursor = part.next;
				if (!cursor) return text;
			}
		};
		expect(await whole(`row:${row}/${primary(table)}`)).toBe(long);
		expect(await whole(`row:${row}`)).toContain(`"Name": ${JSON.stringify(long)}\nThe row has no page.`);
		expect(JSON.parse(await whole(`column:${primary(table)}`))).toMatchObject({ name: "Name", type: "text" });
		expect(await read(uid, id, { address: "row:row_none" })).toMatchObject({ error: "address_not_found" });
		expect(await read(uid, id, { cursor: "nonsense" })).toMatchObject({ error: "invalid_request" });
	});

	it("shows the page of a row", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const { session, table } = await openTable(uid, id);
		const [row] = insert(table, "one");
		await session.flush();
		const page = table.openRowText(row!);
		await until(() => page.connection.get().state === "live", "the page");
		page.doc.transact(() => page.doc.getText("body").insert(0, "Text of the page"), page.localOrigin);
		await until(async () => (await read(uid, id, { address: `row:${row}` })).content.includes("Text of the page"), "the text");
		expect((await read(uid, id)).content).toContain("has a page");
		page.close();
	});

	it("explains itself with and without scripts", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		expect((await read(uid, id, { options: { help: "csv" } })).help).toContain("importCsv(text");
		const plain = await read(uid, id, { scripts: false });
		expect(plain.help).toContain("document_script");
		expect(plain.content).toContain('"Name" text');
	});
});

describe("what tables do not have", () => {
	it("is refused with a reason", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		for (const path of ["/versions/ver_initial/state", "/export?format=md"]) {
			const response = await call(uid, "owner", `/documents/${id}${path}`);
			expect([response.status, await response.json()], path).toMatchObject([422, { error: "unsupported_type" }]);
		}
		const edited = await agent(uid, ada, `/documents/${id}/edit`, { turnId: "t", requestId: "r", ops: [{ op: "append", content: "x" }] });
		expect(edited).toMatchObject({ status: 422, body: { error: "unsupported_type", message: expect.stringContaining("document_script") } });
		const picture = await call(uid, "node:node_1", `/documents/${id}/picture`);
		expect([picture.status, await picture.json()]).toMatchObject([422, { error: "unsupported_type" }]);
	});
});

describe("the life of a table object", () => {
	it("keeps the page of a row in a version, shows it there, and restores it, also after an eviction", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const { session, table } = await openTable(uid, id);
		const [row] = insert(table, "one");
		await session.flush();
		const page = table.openRowText(row!);
		await until(() => page.connection.get().state === "live", "the page");
		const source = page.doc.getText("body");
		page.doc.transact(() => source.insert(0, "old text"), page.localOrigin);
		await until(() => page.connection.get().unsavedUpdates === 0, "the old text to be stored");
		const version = await session.createVersion("v");
		page.doc.transact(() => source.insert(0, "new and "), page.localOrigin);
		await until(() => page.connection.get().unsavedUpdates === 0, "the new text to be stored");
		await evictDurableObject(await objectOf(uid, id));
		const old = await session.openVersion(version.id);
		const before = old.table!.openRowText(row!);
		await until(() => before.connection.get().state === "live", "the old page");
		expect([before.doc.getText("body").toString(), before.readOnly, source.toString()]).toEqual(["old text", true, "new and old text"]);
		await session.restoreVersion(version.id);
		await until(() => source.toString() === "old text", "the open page to follow");
	});
	it("goes on after hibernation: idle windows get the next change, rows and pages stay open", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const [a, b] = [await openTable(uid, id), await openTable(uid, id)];
		const [first, second] = [watch(a.table), watch(b.table)];
		const [one] = insert(a.table, "one");
		await a.session.flush();
		const row = b.table.openRow(one!);
		await until(() => same(second.names(), ["one"]) && row.row.get() !== undefined, "the row at both");
		const states: string[] = [];
		for (const { session } of [a, b]) session.connection.subscribe(() => states.push(session.connection.get().state));

		await evictDurableObject(await objectOf(uid, id));
		const answer = await script(uid, id, 'doc.insert({Name:"two"}); for (const r of doc.rows({Name:"one"})) r.set("Name",r.get("Name").toUpperCase())');
		expect(answer.body, JSON.stringify(answer.body)).toMatchObject({ status: "applied" });
		for (const { names } of [first, second]) await until(() => same(names(), ["ONE", "two"]), "the change after the sleep");
		await until(() => row.row.get()?.cells[primary(b.table)] === "ONE", "the open row");
		await evictDurableObject(await objectOf(uid, id));
		a.table.edit(set(a.table, one!, "1"));
		await until(() => same(second.names(), ["1", "two"]), "an edit that wakes the object");
		// The first thing after a pause names places in an order that the object no longer has.
		await evictDurableObject(await objectOf(uid, id));
		const range = () => ({ queryId: first.query.id, revision: first.query.state.get().revision, from: 0, to: 1, columnIds: [primary(a.table)] });
		const read = await a.table.readRange(range());
		expect(read).toEqual([{ rowId: one, values: ["1"] }]);
		await evictDurableObject(await objectOf(uid, id));
		expect(await a.table.edit([{ op: "range.clear", range: range() }]).result).toMatchObject({ ok: true, rows: 1 });
		expect(states).not.toContain("reconnecting");
	});

	it("keeps a held order over a sleep, and a range edit that wakes the object writes the rows it names", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const [{ session, table }, other] = [await openTable(uid, id), await openTable(uid, id)];
		const { query, names } = watch(table);
		insert(table, "one", "two", "three");
		await session.flush();
		await until(() => same(names(), ["one", "two", "three"]), "the rows");
		const release = query.hold();
		await session.flush();
		const { revision } = query.state.get();
		await evictDurableObject(await objectOf(uid, id));
		other.table.edit([{ op: "rows.insert", rows: [{ rowId: "row_first", cells: { [primary(table)]: "first" } }], place: "start" }]);
		await until(() => query.state.get().waiting.count === 1, "the row to wait");
		expect([names(), query.state.get().revision]).toEqual([["one", "two", "three"], revision]);
		await evictDurableObject(await objectOf(uid, id));
		const range = { queryId: query.id, revision, from: 1, to: 2, columnIds: [primary(table)] };
		expect(await table.edit([{ op: "range.set", range, values: [["TWO"]] }]).result).toMatchObject({ ok: true, rows: 1 });
		expect(names()).toEqual(["one", "TWO", "three"]);
		release();
		await until(() => same(names(), ["first", "one", "TWO", "three"]), "the present order");
	});

	it("tells a client at once that its queries are lost when their names are too long to be kept", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const response = await call(uid, "owner", `/documents/${id}/live`, { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		const messages: { t: string; q?: string }[] = [];
		socket.addEventListener("message", ({ data }) => typeof data === "string" && messages.push(JSON.parse(data) as { t: string }));
		socket.accept();
		const tell = (message: object) => socket.send(JSON.stringify(message));
		tell({ t: "hello", wire: 1, vector: "AA==", clientId: 5 });
		tell({ t: "table.subscribe", n: 1, q: "short", query: { definition: {} }, windows: [] });
		tell({ t: "table.subscribe", n: 2, q: "é".repeat(20_000), query: { definition: {} }, windows: [] });
		await until(() => messages.filter((message) => message.t === "table.lost").length === 2, "both queries to be lost");
		tell({ t: "table.subscribe", n: 3, q: "again", query: { definition: {} }, windows: [] });
		await until(() => messages.some((message) => message.t === "table.revision" && message.q === "again"), "a new query");
		socket.close(1000);
	});

	it("loses nothing when it is stopped, and clients connect again", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const { session, table } = await openTable(uid, id);
		const { names } = watch(table);
		insert(table, "one");
		await session.flush();
		const { body } = await script(uid, id, 'doc.insert({Name:"two"})');
		await evict(uid, id);
		await until(() => session.connection.get().state !== "live", "the connection to drop");
		insert(table, "three");
		await until(() => session.connection.get().state === "live", "reconnection");
		await until(() => same(names(), ["one", "two", "three"]), "all rows");
		expect(await session.revertChange(body.changeId!)).toEqual({ ok: true, kept: { rows: 0, cells: 0, pages: 0, other: 0 } });
		await until(() => same(names(), ["one", "three"]), "the revert");
	});

	it("keeps the list up to date, closes on Trash, and leaves nothing when permanently purged", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const { session, table } = await openTable(uid, id);
		insert(table, "one");
		await script(uid, id, 'doc.insert({Name:"two"})');
		await until(async () => (await ownerOf(uid).list()).items[0]?.lastAgent?.name === "Ada", "the list to follow");
		await ownerOf(uid).delete(id);
		await until(() => session.connection.get().state === "rejected", "the window to end");
		expect(session.connection.get().error?.code).toBe("deleted");
		expect((await ownerOf(uid).list()).items).toEqual([]);
		expect((await script(uid, id, "return 1")).status).toBe(410);
		expect((await call(uid, "owner", `/documents/${id}/purge`, { method: "POST" })).status).toBe(204);
		const left = await runInDurableObject(await objectOf(uid, id), (_object, state) =>
			state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((entry) => entry.name).filter((name) => !name.startsWith("_cf") && name !== "sqlite_sequence"),
		);
		expect(left).toEqual([]);
		expect((await script(uid, id, "return 1")).status).toBe(404);
	});

	it("trims a long history from the alarm, step by step", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const object = await objectOf(uid, id);
		const words = "x".repeat(30_000);
		// 12 x 100 cells of 30 KB, with the value before and after: more than the 24 MiB of history.
		await script(uid, id, 'doc.insert(Array.from({length:100},(_,i)=>({Name:"r"+i})))');
		for (let i = 0; i < 12; i++) {
			const answer = await script(uid, id, 'doc.rows("all").set({Name:data})', { data: `${i}${words}`, seen: (await read(uid, id, { maxBytes: 1_024 })).seen });
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		}
		const size = () => runInDurableObject(object, (_object, state) => state.storage.sql.exec<{ n: number }>("SELECT coalesce(sum(bytes), 0) AS n FROM tbl_changes WHERE expired IS NULL").one().n);
		await evict(uid, id);
		const before = await size();
		expect(before).toBeGreaterThan(24 * 1024 * 1024);
		for (let i = 0; i < 20 && (await size()) > 24 * 1024 * 1024; i++) await runDurableObjectAlarm(object);
		expect(await size()).toBeLessThanOrEqual(24 * 1024 * 1024);
	});
});

describe("the calendar of the owner", () => {
	const zoneOf = async (uid: string, id: string, more: object = {}) => (await script(uid, id, "return today", more)).body.result.timeZone;
	async function hello(uid: string, id: string, timeZone: unknown): Promise<void> {
		const response = await call(uid, "owner", `/documents/${id}/live`, { headers: { upgrade: "websocket" } });
		const socket = response.webSocket!;
		const greeted = new Promise<void>((resolve) => socket.addEventListener("message", () => resolve(), { once: true }));
		socket.accept();
		socket.send(JSON.stringify({ t: "hello", wire: 1, vector: "AA==", clientId: 5, ...(timeZone !== undefined && { timeZone }) }));
		await greeted;
		socket.close(1000);
	}

	it.each(["table", "slides"])("counts for scripts on %s: named, browser, host, UTC", async (type) => {
		const uid = newTenant();
		const { id } = await ownerOf(uid).create({ type, title: "T", idempotencyKey: "k" });
		expect(await zoneOf(uid, id)).toBe("UTC");
		expect(await zoneOf(uid, id, { hostZone: "America/Lima" })).toBe("America/Lima");
		await hello(uid, id, undefined);
		await hello(uid, id, "Mars/Olympus");
		await hello(uid, id, 7);
		expect(await zoneOf(uid, id, { hostZone: "America/Lima" })).toBe("America/Lima");
		await hello(uid, id, "Asia/Shanghai");
		await evict(uid, id);
		expect(await zoneOf(uid, id, { hostZone: "America/Lima" })).toBe("Asia/Shanghai");
		expect(await zoneOf(uid, id, { hostZone: "America/Lima", timeZone: "Europe/Zurich" })).toBe("Europe/Zurich");
	});
});

describe("files of any type", () => {
	const ANY = "application/octet-stream";
	it("are taken by tables only, served as a download, and known better later but never worse", async () => {
		const uid = newTenant();
		const [{ id }, { id: copy }] = [await newTable(uid), await newTable(uid, "Copy")];
		const text = await ownerOf(uid).create({ type: "text", title: "Plan", idempotencyKey: crypto.randomUUID() });
		const { session, table } = await openTable(uid, id);
		expect(table.takesAnyFile!.get()).toBe(true);
		const page = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
		const file = await session.assets.upload(page, ANY);
		expect(file).toMatchObject({ mimeType: ANY, size: page.byteLength });
		const got = await call(uid, "owner", `/documents/${id}/assets/${file.id}`);
		expect(Object.fromEntries(got.headers)).toMatchObject({
			"content-type": ANY, "cache-control": "no-store", "content-disposition": "attachment", "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff",
		});
		expect(new Uint8Array(await got.arrayBuffer())).toEqual(page);

		await expect(session.assets.upload(page, "text/html")).rejects.toMatchObject({ code: "invalid_request" });
		const other = await open(ownerOf(uid), text.id);
		await expect(other.assets.upload(page, ANY)).rejects.toMatchObject({ code: "invalid_request" });
		await expect(other.assets.copyFrom(id, [file.id])).rejects.toMatchObject({ code: "invalid_request" });

		// The same bytes, with their type.
		const type = async (document: string) => (await call(uid, "owner", `/documents/${document}/assets/${file.id}`)).headers.get("content-type");
		const second = await openTable(uid, copy);
		await second.session.assets.copyFrom(id, [file.id]);
		expect(await session.assets.upload(page, "image/png")).toMatchObject({ id: file.id, mimeType: "image/png" });
		expect([await type(id), await type(copy)]).toEqual(["image/png", ANY]);
		expect(await session.assets.upload(page, ANY)).toMatchObject({ mimeType: "image/png" });
		await second.session.assets.copyFrom(id, [file.id]);
		expect([await type(id), await type(copy)]).toEqual(["image/png", "image/png"]);
		// Both at once.
		for (let i = 0; i < 5; i++) {
			const bytes = new TextEncoder().encode(`file ${i}`);
			const [a] = await Promise.all([session.assets.upload(bytes, ANY), session.assets.upload(bytes, "image/png")]);
			expect((await session.assets.get(a.id)).mimeType).toBe("image/png");
		}
	});
});
