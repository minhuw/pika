import type { FilterGroup, TableColumn, TableSchema } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { applySchemaOp } from "../../../packages/documents/src/table-schema.ts";
import { shownColumns } from "../src/documents/modes/table/columns";
import {
	countConditions,
	newCondition,
	operandKind,
	operatorName,
	operatorsOf,
	replaceNode,
	rootOf,
	storedFilter,
	withOperator,
} from "../src/documents/modes/table/filters";
import { addColumn, afterOf, duplicateView, freeName, moveView, newColumn, newView, targetOf } from "../src/documents/modes/table/views";
import { COLUMNS } from "./documents-table-memory";

const schema: TableSchema = {
	revision: 1,
	primaryColumnId: "col_0",
	columns: COLUMNS,
	views: [
		{
			id: "viw_a",
			name: "All",
			type: "table",
			columns: [{ columnId: "col_2" }, { columnId: "col_0" }, { columnId: "col_1", hidden: true }],
		},
		{ id: "viw_b", name: "Table", type: "table", columns: [] },
	],
};
const column = (id: string): TableColumn => COLUMNS.find((item) => item.id === id)!;
const [view] = schema.views as [TableSchema["views"][0]];

describe("columns and views as edits", () => {
	it("puts a new column beside another one, in the table and in the view", () => {
		for (const [side, order] of [
			["left", ["col_2", "new", "col_0"]],
			["right", ["col_2", "col_0", "new"]],
		] as const) {
			const made = { ...newColumn("text", "New"), id: "new" } as TableColumn;
			const next = addColumn(schema, view, made, { columnId: "col_0", side }).reduce(applySchemaOp, schema);
			expect(
				shownColumns(next, next.views[0]!)
					.slice(0, 3)
					.map((item) => item.id),
			).toEqual(order);
			expect(next.columns.map((item) => item.id).indexOf("new")).toBe(side === "left" ? 0 : 1);
			expect(next.views[0]!.columns.find((item) => item.columnId === "col_1")).toMatchObject({ hidden: true });
		}
	});
	it("names new views and copies so that they can be told apart", () => {
		expect(newView(schema, "table").name).toBe("Table 2");
		expect(newView(schema, "board")).toMatchObject({ group: { columnId: "col_2", showEmptyGroups: true } });
		expect(duplicateView(schema, view)).toMatchObject({
			op: "view.add",
			after: "viw_a",
			view: { name: "All copy", columns: view.columns },
		});
		expect(freeName("x", [{ name: "x" }, { name: "x 2" }])).toBe("x 3");
	});
	it("moves into a gap, and not when it stays", () => {
		const ids = ["a", "b", "c"];
		expect([afterOf(ids, "a", 3), afterOf(ids, "c", 0), afterOf(ids, "a", 2)]).toEqual(["c", null, "b"]);
		expect([afterOf(ids, "b", 1), afterOf(ids, "b", 2)]).toEqual([undefined, undefined]);
		expect(moveView(schema, "viw_b", 0)).toEqual([{ op: "view.move", viewId: "viw_b", after: null }]);
	});
	it("keeps the options between the two kinds of select", () => {
		expect(targetOf("multi_select", column("col_2"))).toEqual({ type: "multi_select", options: column("col_2").options });
		expect(targetOf("select", column("col_0"))).toEqual({ type: "select", options: { options: [] } });
		expect(targetOf("number")).toEqual({ type: "number", options: {} });
	});
});

describe("filters", () => {
	it("know the operators and the operand of every type", () => {
		for (const item of COLUMNS)
			for (const op of operatorsOf(item))
				expect(operatorName(op)).not.toBe(op === "is" || op === "contains" ? "" : op.includes("_") ? op : "");
		expect([
			operandKind("date", "before"),
			operandKind("select", "any_of"),
			operandKind("text", "is_empty"),
			operandKind("checkbox", "is"),
		]).toEqual(["day", "choices", "none", "checked"]);
	});
	it("start without a value, and keep it only for an operator of the same kind", () => {
		expect(newCondition(column("col_0"))).toEqual({ columnId: "col_0", type: "text", op: "contains" });
		expect(newCondition(column("col_6"))).toEqual({ columnId: "col_6", type: "link", op: "contains" });
		expect(newCondition(column("col_4"))).toEqual({ columnId: "col_4", type: "date", op: "is" });
		expect(newCondition(column("col_5"))).toMatchObject({ value: true });
		const contains = newCondition(column("col_0"), "contains", "x");
		expect(withOperator(column("col_0"), contains, "starts_with")).toMatchObject({ op: "starts_with", value: "x" });
		expect(withOperator(column("col_0"), contains, "is_empty")).not.toHaveProperty("value");
	});
	it("change at a path, and lose a group with its last condition", () => {
		const a = newCondition(column("col_0"));
		const b = newCondition(column("col_1"));
		const root: FilterGroup = { op: "and", filters: [a, { op: "or", filters: [b] }] };
		expect(replaceNode(root, [1, 0], a)).toEqual({ op: "and", filters: [a, { op: "or", filters: [a] }] });
		expect(replaceNode(root, [1, 0], undefined)).toEqual({ op: "and", filters: [a] });
		expect(storedFilter(replaceNode(rootOf(a), [0], undefined))).toBeUndefined();
		expect(countConditions(root)).toBe(2);
	});
});
