/** A name that was typed for a column, an option or a view, and that the server refused while the table is open. */
import { DocumentError } from "@pika/documents";
import { staleRevision, type TableOp } from "@pika/documents/table";
import { expect, it, vi } from "vitest";
import type { ModeProps } from "../src/documents/mode";
import { change } from "../src/documents/modes/table/state";

const say = async (ops: TableOp[], error = new DocumentError("not_found", "The column does not exist.")) => {
	const notify = vi.fn();
	const session = { table: { edit: () => ({ changeId: "chg", result: Promise.resolve({ ok: false, error, refused: [] }) }) } };
	expect(await change({ session, shell: { notify } } as unknown as ModeProps, ops)).toBe(false);
	return notify.mock.calls;
};
const gray = { id: "opt_1", color: "gray" } as const;

it.each<[string, TableOp]>([
	["column", { op: "column.update", columnId: "col", name: "预算 2027, all teams" }],
	["view", { op: "view.update", viewId: "viw", name: "预算 2027, all teams" }],
	["renamed option", { op: "option.update", columnId: "col", optionId: "opt_1", name: "预算 2027, all teams" }],
	["new option", { op: "option.add", columnId: "col", options: [{ ...gray, name: "预算 2027, all teams" }] }],
])("gives the refused name of a %s back whole", async (_what, op) => {
	expect(await say([op])).toEqual([["The name “预算 2027, all teams” was not saved: The column does not exist.", "error"]]);
	expect(await say([op], staleRevision("r"))).toEqual([
		["The name “预算 2027, all teams” was not saved: The table changed in the meantime. Try again.", "error"],
	]);
});

it("says only the reason where no name was typed", async () => {
	expect(await say([{ op: "column.delete", columnId: "col" }])).toEqual([["The column does not exist.", "error"]]);
	expect(await say([{ op: "option.update", columnId: "col", optionId: "opt_1", color: "red" }])).toEqual([
		["The column does not exist.", "error"],
	]);
});
