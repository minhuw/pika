import type { MemoryTables } from "@pika/docs-table/memory";
import { DocumentError, type DocumentSession } from "@pika/documents";
import type { SelectOptions, TableQueryInput, TableSession } from "@pika/documents/table";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExportDialog, ImportDialog, importIntoNew } from "../src/documents/modes/table/csv";
import { collectCsv, csvFilename } from "../src/documents/modes/table/csv/collect";
import { openCsv, utf8Chunks } from "../src/documents/modes/table/csv/encoding";
import { memoryTables, TABLE } from "./support/memory-table";

const NAME = "col_name";
const NOTE = "col_note";
let session: DocumentSession;
let backend: MemoryTables;
let table: TableSession;
const server = () => backend.table(TABLE);
const unavailable = (message: string) => new DocumentError("unavailable", message);
/** The next import waits after it was applied, before its answer. */
function holdCommit(): { applied: Promise<void> } {
	const { imports } = server();
	const commit = imports.commit.bind(imports);
	let tell = () => {};
	const applied = new Promise<void>((resolve) => {
		tell = resolve;
	});
	vi.spyOn(imports, "commit").mockImplementationOnce(async (id, input) => {
		await commit(id, input);
		tell();
		return new Promise(() => {});
	});
	return { applied };
}

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string): Promise<T> =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (selector: string) => {
	const target = await el(selector);
	await act(async () => void fireEvent.click(target));
};
/** Lists that were open once stay in the page, hidden. */
const OPEN_LIST = "[data-slot='select-content'][data-open]";
const openList = async (name: string) => {
	const trigger = await el(`[data-csv-choice="${name}"]`);
	await act(async () => void fireEvent.click(trigger));
	await el(`${OPEN_LIST} [data-csv-option]`);
	return { trigger, closed: () => waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false")) };
};
const pick = async (name: string, value: string) => {
	const { closed } = await openList(name);
	const option = await el(`${OPEN_LIST} [data-csv-option="${CSS.escape(value)}"]`);
	await act(async () => {
		fireEvent.pointerDown(option);
		fireEvent.click(option);
	});
	await closed();
};
const optionsOf = async (name: string) => {
	const { trigger, closed } = await openList(name);
	const found = [...document.querySelectorAll(`${OPEN_LIST} [data-csv-option]`)].map(
		(item) => `${item.textContent}${item.hasAttribute("data-disabled") ? " (off)" : ""}`,
	);
	await act(async () => void fireEvent.click(trigger));
	await closed();
	return found;
};
const shown = (name: string) => q(`[data-csv-choice="${name}"]`)?.textContent;
const fileOf = (content: BlobPart, name = "tasks.csv") => new File([content], name);
const give = async (...files: File[]) => {
	const input = await el<HTMLInputElement>("[data-csv-file]");
	await act(async () => void fireEvent.change(input, { target: { files } }));
};
const importButton = () => q<HTMLButtonElement>("[data-csv-import]");
async function rows(query: TableQueryInput = { definition: {} }): Promise<Record<string, unknown>[]> {
	const open = table.openQuery(query);
	await waitFor(() => expect(open.state.get().status).toBe("ready"));
	const { total, revision } = open.state.get();
	const columns = table.schema.get()!.columns;
	const read = await table.readRange({ queryId: open.id, revision, from: 0, to: total, columnIds: columns.map(({ id }) => id) });
	open.close();
	return read.map(({ values }) => Object.fromEntries(values.flatMap((value, i) => (value === null ? [] : [[columns[i]!.name, value]]))));
}

beforeEach(async () => {
	Element.prototype.scrollIntoView = () => {};
	backend = await memoryTables({
		revision: 1,
		primaryColumnId: NAME,
		columns: [
			{ id: NAME, name: "Name", type: "text", options: {} },
			{ id: NOTE, name: "Note", type: "text", options: {} },
		],
		views: [{ id: "viw_all", name: "All", type: "table", columns: [{ columnId: NAME }, { columnId: NOTE, hidden: true }] }],
	});
	session = backend.client.open(TABLE);
	await waitFor(() => expect(session.table?.schema.get()).toBeDefined());
	table = session.table!;
});
afterEach(() => {
	cleanup();
	session.close();
	vi.restoreAllMocks();
});

describe("the encoding of a file", () => {
	/** 名称,城市 and two rows, as Excel in Chinese saves it. */
	const GB = new Uint8Array([
		0xc3, 0xfb, 0xb3, 0xc6, 0x2c, 0xb3, 0xc7, 0xca, 0xd0, 0x0a, 0xd5, 0xc5, 0xc8, 0xfd, 0x2c, 0xb1, 0xb1, 0xbe, 0xa9, 0x0a,
	]);
	const TEXT = "名称,城市\n张三,北京\n";
	const utf16 = (text: string, big: boolean) => {
		const view = new DataView(new ArrayBuffer(2 * text.length + 2));
		[0xfeff, ...Array.from(text, (c) => c.charCodeAt(0))].forEach((unit, i) => view.setUint16(2 * i, unit, !big));
		return view.buffer;
	};
	const read = async (content: BlobPart, wanted?: "utf-8") => {
		const source = await openCsv(fileOf(content), wanted && { wanted });
		const parts: Uint8Array[] = [];
		for await (const part of utf8Chunks(source)) parts.push(part);
		const text = await new Blob(parts as Uint8Array<ArrayBuffer>[]).text();
		return {
			encoding: source.encoding,
			text,
			head: new TextDecoder("utf-8", { ignoreBOM: true }).decode(source.head),
			damaged: source.damaged,
			counted: source.bytes === new TextEncoder().encode(text).byteLength,
		};
	};

	it("is found by its mark, or by what fits, and the text arrives as UTF-8 without the mark", async () => {
		const good = { text: TEXT, head: TEXT, damaged: false, counted: true };
		expect(await read(TEXT)).toEqual({ encoding: "utf-8", ...good });
		expect(await read(`\ufeff${TEXT}`)).toEqual({ encoding: "utf-8", ...good });
		expect(await read(GB)).toEqual({ encoding: "gb18030", ...good });
		expect(await read(utf16(TEXT, false))).toEqual({ encoding: "utf-16le", ...good });
		expect(await read(utf16(TEXT, true))).toEqual({ encoding: "utf-16be", ...good });
		expect(await read(new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x2c, 0x31, 0x0a]))).toMatchObject({
			encoding: "windows-1252",
			text: "café,1\n",
		});
		expect(await read(GB, "utf-8")).toMatchObject({ encoding: "utf-8", damaged: true });
	});

	it("is found where the first other byte comes late, and no character breaks at the edge of a piece", async () => {
		const ascii = new TextEncoder().encode("a".repeat(1024 * 1024 - 1));
		const late = await read(new Blob([ascii, GB]));
		expect(late).toMatchObject({ encoding: "gb18030", damaged: false, counted: true });
		expect(late.text.endsWith(TEXT)).toBe(true);
		const split = await read(new Blob([ascii, TEXT]));
		expect(split).toMatchObject({ encoding: "utf-8", damaged: false });
		expect(split.text.endsWith(TEXT)).toBe(true);
	});

	it("refuses what is no CSV, and counts the limit in bytes of UTF-8", async () => {
		await expect(openCsv(fileOf(""))).rejects.toThrow("The file is empty.");
		await expect(openCsv(fileOf(new Uint8Array([0x50, 0x4b, 3, 4, 0])))).rejects.toThrow("Excel workbook");
		// 44 MB in GB18030, 66 MB in UTF-8.
		const chinese = new Uint8Array(1024 * 1024).fill(0xb0);
		const large = new File(
			Array.from({ length: 44 }, () => chinese),
			"large.csv",
		);
		await expect(openCsv(large)).rejects.toMatchObject({ code: "too_large" });
	}, 30_000);
});

describe("the import", () => {
	it("maps the columns, asks what is ambiguous, imports, and one undo takes it back", async () => {
		const onClose = vi.fn();
		render(<ImportDialog table={table} onClose={onClose} />);
		await give(fileOf('name,Due,Price,Junk\nTea,03/04/2026,"1,234",x\nMilk,05/06/2026,"2,500",y\n'));
		await el("[data-csv-columns]");
		// The same name, whatever its case, is the same column.
		expect(shown("target-0")).toBe("To Name");
		expect([shown("target-1"), shown("type-1"), shown("type-2")]).toEqual(["New column", "Date", "Number"]);
		expect(await optionsOf("target-1")).toEqual(["New column", "Skip", "To Name (off)", "To Note"]);

		expect(q("[data-csv-question='dateOrder']")?.textContent).toContain("“03/04/2026” in Due");
		expect(importButton()!.disabled).toBe(true);
		expect(await optionsOf("dateOrder")).toEqual(["Day first: 3 April 2026", "Month first: 4 March 2026"]);
		await pick("dateOrder", "dmy");
		expect(importButton()!.disabled).toBe(true);
		expect(await optionsOf("decimal")).toEqual(["Point is the decimal sign: 1234", "Comma is the decimal sign: 1.234"]);
		await pick("decimal", ".");
		await pick("target-3", "skip");
		expect(importButton()!.disabled).toBe(false);
		await click("[data-csv-import]");
		expect((await el("[data-csv-done]")).textContent).toContain("2 rows imported.");
		expect(await rows()).toEqual([
			{ Name: "Tea", Due: { start: "2026-04-03" }, Price: 1234 },
			{ Name: "Milk", Due: { start: "2026-06-05" }, Price: 2500 },
		]);
		await click("[data-csv-close]");
		expect(onClose).toHaveBeenCalledTimes(1);
		await act(async () => void (await table.undo()));
		expect(await rows()).toEqual([]);
		expect(table.schema.get()!.columns).toHaveLength(2);
	});

	it("asks nothing about a column that is read as text or skipped", async () => {
		render(<ImportDialog table={table} onClose={() => {}} />);
		await give(fileOf("Due\n03/04/2026\n"));
		await el("[data-csv-question]");
		await pick("type-0", "text");
		expect(q("[data-csv-question]")).toBeNull();
		expect(importButton()!.disabled).toBe(false);
		await pick("target-0", "skip");
		expect(q("[data-csv-summary]")?.textContent).toBe("Every column is skipped.");
		expect(importButton()!.disabled).toBe(true);
	});

	it("shows the encoding taken, and reads the file again with another one, delimiter, or header", async () => {
		render(<ImportDialog table={table} onClose={() => {}} />);
		await give(fileOf(new Uint8Array([0xc3, 0xfb, 0xb3, 0xc6, 0x3b, 0x41, 0x0a, 0xd5, 0xc5, 0xc8, 0xfd, 0x3b, 0x42, 0x0a])));
		await waitFor(() => expect(shown("encoding")).toBe("GB18030 (Chinese)"));
		expect([shown("delimiter"), q("[data-csv-column='0']")?.textContent]).toEqual(["Semicolon", expect.stringContaining("名称")]);
		await pick("encoding", "utf-8");
		await el("[data-csv-damaged]");
		await pick("encoding", "gb18030");
		await waitFor(() => expect(q("[data-csv-damaged]")).toBeNull());
		await pick("delimiter", "|");
		await waitFor(() => expect(document.querySelectorAll("[data-csv-column]")).toHaveLength(1));
		await click("[data-csv-check='header']");
		expect(q("[data-csv-check='header']")!.getAttribute("aria-checked")).toBe("false");
		await waitFor(() => expect(q("[data-csv-column='0']")?.textContent).toContain("Column 1"));
	});

	it("lists the cells that cannot be read, and leaves them empty on request", async () => {
		render(<ImportDialog table={table} onClose={() => {}} />);
		await give(fileOf("Name,Price\nTea,1\nMilk,many\n"));
		await el("[data-csv-columns]");
		await pick("type-1", "number");
		await click("[data-csv-import]");
		const problem = await el("[data-csv-problem]");
		expect(problem.textContent).toContain("nothing was imported");
		expect([...problem.querySelectorAll("tbody td")].map((cell) => cell.textContent)).toEqual([
			"3",
			"Price",
			"many",
			'"many" is not a number',
		]);
		expect(await rows()).toEqual([]);
		await click("[data-csv-leave-empty]");
		expect((await el("[data-csv-done]")).textContent).toContain("2 rows imported.");
		expect(q("[role='dialog']")?.textContent).toContain("1 cell could not be read and is empty.");
		expect(q("[data-csv-invalid]")?.textContent).toContain("many");
		expect(await rows()).toEqual([{ Name: "Tea", Price: 1 }, { Name: "Milk" }]);
	});

	it("can be cancelled, stays open until then, and imports the same file afterwards", async () => {
		const onClose = vi.fn();
		render(<ImportDialog table={table} onClose={onClose} />);
		await give(fileOf("Name,Price\nTea,1\n"));
		await el("[data-csv-columns]");
		backend.setDelay(400);
		await click("[data-csv-import]");
		expect((await el("[data-csv-progress]")).textContent).toBe("Sending: 0 B of 17 B");
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
		expect(onClose).not.toHaveBeenCalled();
		await click("[data-csv-cancel]");
		expect((await el("[data-csv-notice]")).textContent).toBe("The import was cancelled. Nothing was added.");
		backend.setDelay(0);
		expect(await rows()).toEqual([]);
		await click("[data-csv-import]");
		await el("[data-csv-done]");
		expect(await rows()).toEqual([{ Name: "Tea", Price: 1 }]);
	});

	it("takes rows back that were written already, promises no more than that, and can go on from the open dialog", async () => {
		render(<ImportDialog table={table} onClose={() => {}} />);
		await give(fileOf("Name,Price\nTea,1\nMilk,2\n"));
		await el("[data-csv-columns]");
		const { applied } = holdCommit();
		await click("[data-csv-import]");
		await act(async () => applied);
		expect(server().reads.rowCount).toBe(2);
		const [tea] = server().reads.query({ limit: 10 }).rows;
		server().edit({ changeId: "chg_theirs", ops: [{ op: "cells.set", rows: [{ rowId: tea!.id, cells: { [NOTE]: "Kept" } }] }] });
		await click("[data-csv-cancel]");
		expect((await el("[data-csv-notice]")).textContent).toContain("were taken back, except those somebody edited in the meantime");
		expect(
			server()
				.reads.query({ limit: 10 })
				.rows.map((row) => row.cells.Name),
		).toEqual(["Tea"]);
		// The columns of the first attempt are used up; the dialog sends new ones.
		await click("[data-csv-import]");
		expect((await el("[data-csv-done]")).textContent).toContain("2 rows imported.");
	});

	it("imports the same file again after an undo", async () => {
		const file = fileOf("Name,State\nTea,open\nMilk,done\nRice,open\nSalt,done\n");
		render(<ImportDialog table={table} onClose={() => {}} />);
		await give(file);
		await el("[data-csv-columns]");
		for (let n = 0; n < 2; n += 1) {
			await click("[data-csv-import]");
			expect((await el("[data-csv-done]")).textContent).toContain("4 rows imported.");
			await waitFor(() => expect(table.schema.get()!.columns.map(({ type }) => type)).toEqual(["text", "text", "select"]));
			await act(async () => void (await table.undo()));
			expect(await rows()).toEqual([]);
			await waitFor(() => expect(table.schema.get()!.columns).toHaveLength(2));
			cleanup();
			render(<ImportDialog table={table} onClose={() => {}} file={file} />);
			await el("[data-csv-columns]");
		}
	});

	it("adds missing options to new columns by default, and to a column of the table only on request, with its name", async () => {
		await table.edit([
			{
				op: "column.add",
				column: { id: "col_state", name: "State", type: "select", options: { options: [{ id: "opt_open", name: "open", color: "gray" }] } },
			},
		]).result;
		const optionsNow = (name: string) =>
			((table.schema.get()!.columns.find((column) => column.name === name)?.options as SelectOptions | undefined)?.options ?? []).map(
				(option) => option.name,
			);
		render(<ImportDialog table={table} onClose={() => {}} />);
		await give(fileOf("Name,State\nTea,open\nMilk,later\n"));
		const check = await el("[data-csv-check='options']");
		expect(check.getAttribute("aria-checked")).toBe("false");
		expect(check.closest("label")!.textContent).toContain("would add them to State, which the table has already");
		await click("[data-csv-import]");
		expect((await el("[data-csv-problem]")).textContent).toContain("1 cell cannot be read, so nothing was imported.");
		await click("[data-csv-check='options']");
		await click("[data-csv-import]");
		expect((await el("[data-csv-done]")).textContent).toContain("1 option was added.");
		await waitFor(() => expect(optionsNow("State")).toEqual(["open", "later"]));
		await act(async () => void (await table.undo()));
		await waitFor(() => expect(optionsNow("State")).toEqual(["open"]));
		cleanup();
		// Any text can become a select, and its options come from the whole file.
		render(<ImportDialog table={table} onClose={() => {}} />);
		await give(fileOf("Name,Kind\nTea,leaf\nMilk,liquid\n"));
		await el("[data-csv-columns]");
		await pick("type-1", "select");
		expect(q("[data-csv-check='options']")!.getAttribute("aria-checked")).toBe("true");
		await click("[data-csv-import]");
		await el("[data-csv-done]");
		await waitFor(() => expect(optionsNow("Kind")).toEqual(["leaf", "liquid"]));
	});

	it("says that CSV is not available, and can try again", async () => {
		render(<ImportDialog table={table} file={fileOf("Name\nTea\n")} onClose={() => {}} />);
		await el("[data-csv-columns]");
		cleanup();
		backend.failNext("previewCsv", unavailable("The server is away"));
		render(<ImportDialog table={table} onClose={() => {}} />);
		await give(fileOf("Name\nTea\n"));
		expect((await el("[data-csv-problem]")).textContent).toBe(
			"CSV is not available now. The server is away. Check the connection and try again.",
		);
		await give(fileOf("a\n"), fileOf("b\n"));
		expect(q("[data-csv-problem]")?.textContent).toBe("Choose one file at a time.");
		await give(fileOf("Name\nTea\n"));
		await el("[data-csv-columns]");
	});

	it("counts the line of a cell with a line break as a spreadsheet does, over the edge of the preview too", async () => {
		render(<ImportDialog table={table} onClose={() => {}} />);
		await give(fileOf(`Name,Price\n"two\nlines",1\n${`${"x".repeat(80)},2\n`.repeat(5_000)}Milk,many\n`));
		await el("[data-csv-columns]");
		expect(shown("type-1")).toBe("Number");
		await click("[data-csv-import]");
		const problem = await el("[data-csv-problem]");
		expect([...problem.querySelectorAll("tbody td")].map((cell) => cell.textContent)).toEqual([
			"5003",
			"Price",
			"many",
			'"many" is not a number',
		]);
	});
});

describe("a new table from a file", () => {
	it("names the rows by the first text column", async () => {
		await importIntoNew([fileOf("Price,Product\n1.5,Tea\n2,Milk\n")], { table: table });
		await waitFor(async () =>
			expect(await rows()).toEqual([
				{ Product: "Tea", Price: 1.5 },
				{ Product: "Milk", Price: 2 },
			]),
		);
	});
	it("keeps a select of a long file, with the options that come late", async () => {
		const pad = "x".repeat(60);
		const long = `Name,State\n${`Tea ${pad},open\nMilk ${pad},done\n`.repeat(2_500)}Rice,later\n`;
		expect(long.length).toBeGreaterThan(256 * 1024);
		await importIntoNew([fileOf(long)], { table: table });
		await waitFor(() => expect(table.schema.get()!.columns.map(({ name, type }) => `${name} ${type}`)).toContain("State select"));
		const state = table.schema.get()!.columns.find((column) => column.name === "State")!.options as SelectOptions;
		expect(state.options.map((option) => option.name)).toEqual(["open", "done", "later"]);
		const all = await rows();
		expect([all.length, all.at(-1)]).toEqual([5_001, { Name: "Rice", State: state.options[2]!.id }]);
	});
	it("refuses what would need an answer, a cell that cannot be read, and two files", async () => {
		await expect(importIntoNew([fileOf("Due\n03/04/2026\n")], { table: table })).rejects.toThrow(
			'"Due" has dates that can be read in two ways, such as 03/04/2026.',
		);
		// The bad number comes after the part that the preview sees.
		const late = `Item,Price\n${`Tea ${"x".repeat(80)},1\n`.repeat(4_000)}Milk,many\n`;
		await expect(importIntoNew([fileOf(late)], { table: table })).rejects.toThrow('Line 4002, Price: "many" is not a number.');
		await expect(importIntoNew([fileOf("a"), fileOf("b")], { table: table })).rejects.toThrow("one CSV file");
		expect(await rows()).toEqual([]);
	});
});

describe("the export", () => {
	const VIEW: TableQueryInput = { viewId: "viw_all" };
	const save = vi.fn<(blob: Blob, filename: string) => void>();
	const onClose = vi.fn();
	const open = () => render(<ExportDialog table={table} query={{ ...VIEW }} title="Tasks: 2026/12" onClose={onClose} save={save} />);
	const saved = async () => [...new Uint8Array(await save.mock.calls[0]![0].arrayBuffer())];
	const bytes = (text: string) => [...new TextEncoder().encode(text)];
	beforeEach(async () => {
		save.mockClear();
		onClose.mockClear();
		const place = { after: null, before: null };
		await table.edit([
			{
				op: "rows.insert",
				rows: [
					{ rowId: "row_1", cells: { [NAME]: "=1+1", [NOTE]: "+49" } },
					{ rowId: "row_2", cells: { [NAME]: "茶, grün" } },
				],
				place,
			},
		]).result;
	});

	it("writes this view or everything, with the options for Excel, which are off at first", async () => {
		open();
		await waitFor(() => expect(q("[data-csv-rows]")?.textContent).toBe("2 rows"));
		expect(q("[data-csv-formulas]")?.textContent).toBe("1 text begins like a formula.");
		expect(q("[data-csv-check='safe']")?.getAttribute("aria-checked")).toBe("false");
		await click("[data-csv-export]");
		await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
		expect(save.mock.calls[0]![1]).toBe("Tasks 2026 12 - All.csv");
		expect(await saved()).toEqual(bytes('Name\n=1+1\n"茶, grün"\n'));
		cleanup();
		save.mockClear();
		open();
		await click("[data-csv-scope='all']");
		await waitFor(() => expect(q("[data-csv-formulas]")?.textContent).toBe("2 texts begin like a formula."));
		await click("[data-csv-check='safe']");
		await click("[data-csv-check='mark']");
		await click("[data-csv-export]");
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		expect(save.mock.calls[0]![1]).toBe("Tasks 2026 12.csv");
		expect(await saved()).toEqual([0xef, 0xbb, 0xbf, ...bytes("Name,Note\n'=1+1,'+49\n\"茶, grün\",\n")]);
	});

	it("writes a view with its hidden columns, sorts, and search, and counts the same", async () => {
		const more = ["=bx", "ax", "-cx", "zzx"].map((name, i) => ({ rowId: `row_m${i}`, cells: { [NAME]: name, [NOTE]: "=hidden" } }));
		await table.edit([
			{ op: "rows.insert", rows: more, place: "start" },
			{ op: "view.update", viewId: "viw_all", settings: { sorts: [{ columnId: NAME, direction: "desc" }] } },
		]).result;
		render(<ExportDialog table={table} query={{ ...VIEW, search: "x" }} title="Tasks" onClose={onClose} save={save} />);
		await waitFor(() => expect(q("[data-csv-rows]")?.textContent).toBe("4 rows"));
		// The hidden notes do not count.
		expect(q("[data-csv-formulas]")?.textContent).toBe("2 texts begin like a formula.");
		await click("[data-csv-export]");
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		const text = await save.mock.calls[0]![0].text();
		const names = (await rows({ ...VIEW, search: "x" })).map((row) => row.Name);
		expect(text.trim().split(/\r?\n/)).toEqual(["Name", ...names]);
		expect(names[0]).toBe("zzx");
	});

	it("saves nothing when the line is cut or the owner cancels", async () => {
		open();
		const { reads } = server();
		const real = reads.openExport.bind(reads);
		const cut = vi.spyOn(reads, "openExport").mockImplementation((input) => {
			const file = real(input);
			const next = file.next.bind(file);
			let parts = 0;
			file.next = () => {
				if (parts++ > 0) throw unavailable("The line was cut");
				return next();
			};
			return file;
		});
		await waitFor(() => expect(q<HTMLButtonElement>("[data-csv-export]")?.disabled).toBe(false));
		await click("[data-csv-export]");
		expect((await el("[data-csv-problem]")).textContent).toContain(
			"The line was cut. Check the connection and try again. No file was saved.",
		);
		cut.mockRestore();
		backend.setDelay(300);
		await click("[data-csv-export]");
		await click("[data-csv-cancel]");
		await el("[data-csv-export]");
		backend.setDelay(0);
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(q("[data-csv-problem]")).toBeNull();
		expect(save).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
	});

	it("says when it cannot be counted, and counts again on request", async () => {
		vi.spyOn(table, "inspectCsvExport").mockRejectedValueOnce(unavailable("Offline"));
		open();
		expect((await el("[data-csv-problem]")).textContent).toContain("CSV is not available now. Offline.");
		await click("[data-csv-retry]");
		await waitFor(() => expect(q("[data-csv-rows]")?.textContent).toBe("2 rows"));
	});

	it("never takes an export that was stopped for a complete file", async () => {
		const abort = new AbortController();
		const collecting = collectCsv(table.exportCsv({}), { signal: abort.signal, onBytes: () => abort.abort(new Error("enough")) });
		await expect(collecting).rejects.toThrow("enough");
		// The end can come in the same moment as the abort, from a source that stops at once.
		const late = new AbortController();
		const ending: AsyncIterable<Uint8Array> = {
			[Symbol.asyncIterator]: () => ({
				next: () => {
					const done = Promise.resolve({ done: true as const, value: undefined });
					late.abort(new Error("stopped"));
					return done;
				},
			}),
		};
		await expect(collectCsv(ending, { signal: late.signal, onBytes: () => {} })).rejects.toThrow("stopped");
	});

	it.each([
		["Tasks", undefined, "Tasks.csv"],
		["Tasks", "Gates", "Tasks - Gates.csv"],
		["Tasks", "Tasks", "Tasks - Tasks.csv"],
		["周日 排班", "北门/西门：早班", "周日 排班 - 北门 西门：早班.csv"],
		["Q4: a\\b", 'x*?"<>|\ny', "Q4 a b - x y.csv"],
		[" / ", undefined, "Table.csv"],
		[" / ", ":*?", "Table - View.csv"],
		["\u202e\u200b", "\u200b", "Table - View.csv"],
		["..", ".hidden", "Table - hidden.csv"],
	])("names the file of the table %j and the view %j", (title, view, name) => {
		expect(csvFilename(title, view)).toBe(name);
	});
	it("keeps names short enough for a disk, both parts, and no character cut in half", () => {
		const long = csvFilename("排".repeat(300), `${"a".repeat(79)}👩‍👩‍👧 view`);
		expect(long).toBe(`${"排".repeat(40)} - ${"a".repeat(79)}.csv`);
		expect(new TextEncoder().encode(long).length).toBeLessThan(230);
		expect(csvFilename("排".repeat(300))).toBe(`${"排".repeat(40)}.csv`);
	});
});
