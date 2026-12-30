/** Filters as the editor changes them: a list of conditions and of groups of conditions, joined by "and" or "or". */
import { columnType } from "@pika/docs-table";
import type { JsonValue } from "@pika/documents";
import {
	type AgentFilter,
	type FilterCondition,
	type FilterGroup,
	type FilterNode,
	isFilterGroup,
	type TableColumn,
	type TableSchema,
} from "@pika/documents/table";
import { hasOptions, optionsOf } from "./options";

const OPERATOR_NAMES: Record<string, string> = {
	is: "is",
	is_not: "is not",
	contains: "contains",
	not_contains: "does not contain",
	starts_with: "starts with",
	ends_with: "ends with",
	is_empty: "is empty",
	is_not_empty: "is not empty",
	eq: "=",
	ne: "≠",
	lt: "<",
	lte: "≤",
	gt: ">",
	gte: "≥",
	any_of: "is any of",
	none_of: "is none of",
	all_of: "has all of",
	before: "is before",
	after: "is after",
	on_or_before: "is on or before",
	on_or_after: "is on or after",
};
export const operatorName = (op: string): string => OPERATOR_NAMES[op] ?? op;
export const operatorsOf = (column: Pick<TableColumn, "type">): readonly string[] => columnType(column.type).operators;
export const canFilter = (column: Pick<TableColumn, "type">): boolean => operatorsOf(column).length > 0;
export const canSort = (column: Pick<TableColumn, "type">): boolean => columnType(column.type).sortKeyKind !== null;
export const canGroup = (column: Pick<TableColumn, "type">): boolean => columnType(column.type).groupable;

export type OperandKind = "none" | "text" | "number" | "day" | "choices" | "checked";
export function operandKind(type: string, op: string): OperandKind {
	if (op === "is_empty" || op === "is_not_empty") return "none";
	switch (type) {
		case "number":
			return "number";
		case "checkbox":
			return "checked";
		case "date":
		case "created_time":
		case "edited_time":
			return "day";
		case "select":
		case "multi_select":
		case "created_by":
		case "edited_by":
			return "choices";
		default:
			return "text";
	}
}

/** Of text the first letters already find something. With "is" there would be no rows until the last one is typed. */
const firstOperator = (column: TableColumn): string =>
	column.type === "text" || column.type === "link" ? "contains" : operatorsOf(column)[0]!;

/** Without a value it counts as absent, so nothing disappears before the person has said what to look for. */
export function newCondition(column: TableColumn, op: string = firstOperator(column), value?: JsonValue): FilterCondition {
	const kind = operandKind(column.type, op);
	const operand = kind === "checked" ? (value ?? true) : kind === "none" ? undefined : value;
	return { columnId: column.id, type: column.type, op, ...(operand !== undefined && { value: operand }) } as FilterCondition;
}
/** The value stays where the other operator takes one of the same kind. */
export function withOperator(column: TableColumn, condition: FilterCondition, op: string): FilterCondition {
	const same = operandKind(column.type, op) === operandKind(condition.type, condition.op);
	return newCondition(column, op, same ? (condition.value ?? undefined) : undefined);
}

export const rootOf = (filter: FilterNode | undefined): FilterGroup =>
	filter ? (isFilterGroup(filter) ? filter : { op: "and", filters: [filter] }) : { op: "and", filters: [] };
/** A filter without conditions is none. */
export const storedFilter = (root: FilterGroup): FilterNode | undefined => (root.filters.length > 0 ? root : undefined);

/** Replaces the node at a path of positions, or takes it out. A group that loses its last condition goes too. */
export function replaceNode(root: FilterGroup, path: readonly number[], node: FilterNode | undefined): FilterGroup {
	const [at, ...rest] = path;
	if (at === undefined) return node && isFilterGroup(node) ? node : { ...root, filters: [] };
	const child = root.filters[at];
	let next = node;
	if (rest.length > 0 && child && isFilterGroup(child)) {
		const changed = replaceNode(child, rest, node);
		next = changed.filters.length > 0 ? changed : undefined;
	}
	return { ...root, filters: root.filters.flatMap((item, i) => (i === at ? (next ?? []) : item)) };
}
/** With names, as the tools for agents take it. People stay ids, which the tools take too. */
export function filterForAgent(schema: TableSchema, node: FilterNode): AgentFilter {
	if (isFilterGroup(node)) return { op: node.op, filters: node.filters.map((child) => filterForAgent(schema, child)) };
	const { op } = node;
	const column = schema.columns.find(({ id }) => id === node.columnId);
	const unique = column && schema.columns.filter(({ name }) => name === column.name).length === 1;
	const value = node.value as JsonValue | undefined;
	const names =
		column && hasOptions(column) && Array.isArray(value)
			? value.map((id) => optionsOf(column).find((option) => option.id === id)?.name ?? id)
			: value;
	return { column: unique ? column.name : node.columnId, op, ...(names !== undefined && names !== null && { value: names }) };
}
export const countConditions = (node: FilterNode | undefined): number =>
	!node ? 0 : isFilterGroup(node) ? node.filters.reduce((sum, child) => sum + countConditions(child), 0) : 1;
