/** CSV files over HTTP, in real Durable Objects and with the client of the web app. */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { type DocumentSession, newId } from "@pika/documents";
import type { CsvColumnTarget, CsvImport, TableColumn, TableSession } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { ada, agent, call, create, evict, newTenant, objectOf, open, ownerOf, until } from "./people.ts";

const encode = (text: string) => new TextEncoder().encode(text);
async function newTable(uid: string): Promise<{ id: string; session: DocumentSession; table: TableSession }> {
	const { id } = await ownerOf(uid).create({ type: "table", title: "T", idempotencyKey: crypto.randomUUID() });
	const session = await open(ownerOf(uid), id);
	await until(() => session.table!.schema.get() !== undefined, "the schema");
	return { id, session, table: session.table! };
}
const newColumns = (...columns: [name: string, type: string][]): CsvColumnTarget[] =>
	columns.map(([name, type]) => ({ to: "new", column: { id: newId("col"), name, type, options: {} } as TableColumn }));
const FORMAT = { delimiter: ",", header: true, conventions: {} };
async function* chunksOf(text: string): AsyncGenerator<Uint8Array> {
	yield encode(text);
}
const importing = (table: TableSession, text: string, columns: CsvColumnTarget[], more: Partial<CsvImport> = {}) =>
	table.importCsv({ chunks: chunksOf(text), format: FORMAT, columns, invalid: "refuse", ...more });
async function textOf(pieces: AsyncIterable<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	for await (const piece of pieces) text += decoder.decode(piece, { stream: true });
	return text;
}
/** About 6 MB: more than what lies between the object and a reader who does not read. */
const LARGE = `Title,Text\n${Array.from({ length: 3_000 }, (_, i) => `row ${i},${`${i} `.repeat(400)}`).join("\n")}\n`;
const sql = <T extends Record<string, SqlStorageValue>>(uid: string, id: string, text: string) => objectOf(uid, id).then((object) => runInDurableObject(object, (_object, state) => state.storage.sql.exec<T>(text).toArray()));
const count = async (uid: string, id: string, table: string) => (await sql<{ n: number }>(uid, id, `SELECT count(*) AS n FROM ${table}`))[0]!.n;
const exporting = (uid: string, id: string, signal?: AbortSignal) => call(uid, "owner", `/documents/${id}/csv/export`, { method: "POST", body: "{}", ...(signal && { signal }) });
const put = (uid: string, id: string, importId: string, index: number, bytes: Uint8Array) =>
	call(uid, "owner", `/documents/${id}/csv/imports/${importId}/chunks/${index}`, { method: "PUT", body: bytes as Uint8Array<ArrayBuffer> }).then((response) => response.text().then(() => response.status));

describe("a CSV file", () => {
	it("is previewed, imported as one change, exported, and taken back", async () => {
		const uid = newTenant();
		const { id, table } = await newTable(uid);
		const text = 'Name,Qty,Due\n"a, b",1.5,2026-03-04\nZürich,2,\n';
		const preview = await table.previewCsv(encode(text));
		expect(preview.columns.map(({ name, suggested }) => [name, suggested.type])).toEqual([["Name", "text"], ["Qty", "number"], ["Due", "date"]]);
		expect(await table.previewCsv(encode("a;b\n1;2\n"), { delimiter: "," })).toMatchObject({ format: { delimiter: "," } });
		const job = importing(table, text, [{ to: "column", columnId: table.schema.get()!.primaryColumnId }, ...newColumns(["Qty", "number"], ["Due", "date"])]);
		expect(await job.result).toMatchObject({ rows: 2, invalidCells: 0 });
		await until(() => table.schema.get()!.columns.length === 3, "the columns");
		expect(await textOf(table.exportCsv({}))).toBe(text);
		expect(await table.inspectCsvExport({})).toEqual({ rows: 2, formulaCells: 0 });
		const { changeId } = await job.result;
		expect((await call(uid, "owner", `/documents/${id}/csv/imports/${changeId}`, { method: "DELETE" })).status).toBe(204);
		expect(await textOf(table.exportCsv({}))).toBe("Name\n");
		expect(await put(uid, id, changeId, 0, encode("x"))).toBe(404);
	});

	it("with 30 new columns can be imported and taken back again and again, beside a version", async () => {
		const uid = newTenant();
		const { id, session, table } = await newTable(uid);
		const names = Array.from({ length: 30 }, (_, i) => `C${i}`);
		const text = `${names.join()}\n${names.map((name) => `${name} text`).join()}\n`;
		const columns = () => newColumns(...names.map((name): [string, string] => [name, "text"]));
		await importing(table, text, columns().slice(0, 29).concat({ to: "skip" })).result;
		await session.createVersion("Wide");
		for (let i = 0; i < 6; i++) {
			const { changeId } = await importing(table, text, columns()).result;
			expect((await call(uid, "owner", `/documents/${id}/csv/imports/${changeId}`, { method: "DELETE" })).status).toBe(204);
		}
		expect((await textOf(table.exportCsv({}))).split("\n")[1]).toBe(`,${names.slice(0, 29).map((name) => `${name} text`).join()}`);
	});

	it("names the cells that cannot be read, and changes nothing then", async () => {
		const uid = newTenant();
		const { id, table } = await newTable(uid);
		await expect(importing(table, "Qty\n1\nmany\n", newColumns(["Qty", "number"])).result).rejects.toMatchObject({ code: "invalid_operation", details: { invalidCells: 1, invalid: [{ line: 3, text: "many" }] } });
		expect(await count(uid, id, "tbl_rows")).toBe(0);
	});

	it("can be sent again after an answer was lost, also when the object was stopped in between", async () => {
		const uid = newTenant();
		const { id, table } = await newTable(uid);
		const parts = [encode("Name\none\ntw"), encode("o\nthree\n")];
		expect(await put(uid, id, "imp_again", 1, parts[1]!)).toBe(400);
		expect(await put(uid, id, "imp_again", 0, parts[0]!)).toBe(204);
		expect(await put(uid, id, "imp_again", 0, parts[0]!)).toBe(204);
		await evict(uid, id);
		expect(await put(uid, id, "imp_again", 1, parts[1]!)).toBe(204);
		const body = JSON.stringify({ chunks: 2, bytes: parts[0]!.byteLength + parts[1]!.byteLength, format: FORMAT, columns: [{ to: "column", columnId: table.schema.get()!.primaryColumnId }], invalid: "refuse" });
		const commit = async () => (await call(uid, "owner", `/documents/${id}/csv/imports/imp_again/commit`, { method: "POST", body })).json();
		const [first, second] = await Promise.all([commit(), commit()]);
		expect(first).toEqual({ changeId: "imp_again", rows: 3, invalidCells: 0, invalid: [] });
		expect(second).toEqual(first);
		await evict(uid, id);
		expect(await commit()).toEqual(first);
		expect(await count(uid, id, "tbl_rows")).toBe(3);
	});

	it("is refused where it is too large, malformed, or not for a table, and to agents", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		const mebibyte = 1024 * 1024;
		expect(await put(uid, id, "imp_large", 0, new Uint8Array(mebibyte + 1))).toBe(413);
		expect(await put(uid, id, "imp_large", 0, new Uint8Array(mebibyte).fill(97))).toBe(204);
		const send = async (scope: string, method: string, path: string, body?: string) => {
			const response = await call(uid, scope, `/documents/${path}`, { method, ...(body !== undefined && { body }) });
			return [response.status, ((await response.json()) as { error: string }).error];
		};
		expect(await send("owner", "POST", `${id}/csv/preview?format=x`, "a")).toEqual([400, "invalid_request"]);
		expect(await send("owner", "POST", `${id}/csv/preview?format=[]`, "a")).toEqual([400, "invalid_request"]);
		expect(await send("owner", "POST", `${id}/csv/preview`, "a".repeat(mebibyte + 1))).toEqual([413, "too_large"]);
		expect(await send("owner", "POST", `${id}/csv/export`, '{"query":{"viewId":"viw_none"}}')).toEqual([404, "not_found"]);
		expect(await send("owner", "GET", `${id}/csv/export`)).toEqual([404, "not_found"]);
		expect(await send("owner", "POST", `${id}/csv/imports/imp_large/commit`, "{}")).toEqual([400, "invalid_request"]);
		for (const [method, path] of [["POST", "preview"], ["POST", "export"], ["PUT", "imports/imp_x/chunks/0"], ["POST", "imports/imp_x/commit"], ["DELETE", "imports/imp_x"]] as const) {
			expect(await send("node:node_1", method, `${id}/csv/${path}`, method === "DELETE" ? undefined : "{}"), path).toEqual([404, "not_found"]);
		}
		const text = await create(ownerOf(uid), "x");
		expect(await send("owner", "POST", `${text.id}/csv/export`, "{}")).toEqual([422, "unsupported_type"]);
	});

	it("goes away when nobody goes on with its upload", async () => {
		const uid = newTenant();
		const { id } = await newTable(uid);
		expect(await put(uid, id, "imp_left", 0, encode("Name\none\n"))).toBe(204);
		const object = await objectOf(uid, id);
		const alarm = () => runInDurableObject(object, (_object, state) => state.storage.getAlarm());
		expect(await alarm()).toBeLessThanOrEqual(Date.now() + 60 * 60_000);
		await runDurableObjectAlarm(object);
		expect(await count(uid, id, "blobs")).toBe(1);
		// The alarm comes again by itself.
		expect(await alarm()).toBeGreaterThan(Date.now());
		await sql(uid, id, "UPDATE tbl_imports SET at = at - 3600000");
		await runDurableObjectAlarm(object);
		expect([await count(uid, id, "blobs"), await count(uid, id, "tbl_imports")]).toEqual([0, 0]);
	});
});

describe("an export", () => {
	async function large() {
		const uid = newTenant();
		const made = await newTable(uid);
		await importing(made.table, LARGE, newColumns(["Title", "text"], ["Text", "text"])).result;
		return { uid, ...made };
	}
	it("waits for a slow reader, and is as the table was when it began", async () => {
		const { uid, id } = await large();
		const response = await exporting(uid, id);
		expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
		expect(response.headers.get("content-disposition")).toBe("attachment");
		const reader = response.body!.getReader();
		const parts = [(await reader.read()).value!];
		await new Promise((resolve) => setTimeout(resolve, 300));
		const edited = await agent(uid, ada, `/documents/${id}/script`, { script: 'doc.rows({Title:{contains:"9"}}).set({Text:"changed"})', turnId: "t", seen: (await agent<{ seen: number }>(uid, ada, `/documents/${id}/read`, { scripts: true })).body.seen });
		expect(edited.status, JSON.stringify(edited.body)).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 300));
		// The next piece would note what the cells were before the change.
		expect(await count(uid, id, "tbl_export_past")).toBe(0);
		for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
		const text = new TextDecoder().decode(new Uint8Array(await new Blob(parts as Uint8Array<ArrayBuffer>[]).arrayBuffer()));
		const lines = text.split("\n");
		expect(lines).toHaveLength(3_002);
		expect(text).not.toContain("changed");
		expect(await count(uid, id, "tbl_export_past")).toBe(0);
	});

	it("is ended when its reader goes away: before the first piece, in the middle, and by the signal of the request", async () => {
		const { uid, id, table } = await large();
		// More than can run at the same time, so an export that stays open would refuse a later one.
		for (let i = 0; i < 27; i++) {
			const abort = new AbortController();
			let response = await exporting(uid, id, abort.signal);
			for (let wait = 0; response.status === 503 && wait < 50; wait++) {
				await response.text();
				await new Promise((resolve) => setTimeout(resolve, 20));
				response = await exporting(uid, id, abort.signal);
			}
			expect(response.status, `export ${i}`).toBe(200);
			if (i % 3 === 0) await response.body!.cancel();
			else {
				const reader = response.body!.getReader();
				await reader.read();
				if (i % 3 === 1) await reader.cancel();
				else {
					abort.abort();
					await reader.read().catch(() => {});
				}
			}
		}
		// What it kept of changed cells goes too.
		const reader = (await exporting(uid, id)).body!.getReader();
		await reader.read();
		const { seen } = (await agent<{ seen: number }>(uid, ada, `/documents/${id}/read`, { scripts: true })).body;
		expect((await agent(uid, ada, `/documents/${id}/script`, { script: 'doc.rows("all").set({Text:"changed"})', turnId: "t", seen })).status).toBe(200);
		await until(async () => {
			await reader.read();
			return (await count(uid, id, "tbl_export_past")) > 0;
		}, "the old values");
		await reader.cancel();
		await until(async () => (await count(uid, id, "tbl_export_past")) === 0, "the old values to go");
		// The iterator of the client, left in the middle.
		for await (const piece of table.exportCsv({})) {
			expect(piece.byteLength).toBeGreaterThan(0);
			break;
		}
	});

	it("ends with an error, not like a whole file, when the document is trashed or permanently deleted", async () => {
		const { uid, id } = await large();
		const reader = (await exporting(uid, id)).body!.getReader();
		await reader.read();
		await ownerOf(uid).delete(id);
		const rest = async () => {
			while (!(await reader.read()).done);
		};
		await expect(rest()).rejects.toThrow();
		expect((await exporting(uid, id)).status).toBe(410);
		expect((await call(uid, "owner", `/documents/${id}?permanent=1`, { method: "DELETE" })).status).toBe(204);
		expect((await exporting(uid, id)).status).toBe(404);
	});

	it("that nobody reads any more is ended by the alarm", async () => {
		const { uid, id } = await large();
		const reader = (await exporting(uid, id)).body!.getReader();
		await reader.read();
		const object = await objectOf(uid, id);
		const now = Date.now;
		await runInDurableObject(object, async (instance) => {
			Date.now = () => now() + 6 * 60_000;
			try {
				await (instance as unknown as { alarm(): Promise<void> }).alarm();
			} finally {
				Date.now = now;
			}
		});
		const rest = async () => {
			while (!(await reader.read()).done);
		};
		await expect(rest()).rejects.toThrow();
	});
});

it("an import that goes on ends when the document is trashed, and leaves nothing after permanent purge", async () => {
	const uid = newTenant();
	const { id, table } = await newTable(uid);
	const job = importing(table, LARGE, newColumns(["Title", "text"], ["Text", "text"]));
	await until(() => job.progress.get().state === "applying", "the commit");
	await until(async () => (await count(uid, id, "tbl_staged")) > 0, "the first rows");
	await ownerOf(uid).delete(id);
	await expect(job.result).rejects.toMatchObject({ code: "deleted" });
	expect((await call(uid, "owner", `/documents/${id}?permanent=1`, { method: "DELETE" })).status).toBe(204);
	const left = await sql<{ name: string }>(uid, id, "SELECT name FROM sqlite_master WHERE type = 'table'");
	expect(left.map(({ name }) => name).filter((name) => !name.startsWith("_cf") && name !== "sqlite_sequence")).toEqual([]);
});
