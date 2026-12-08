import type { Gap } from "../types.ts";
import { collapseSpace } from "../utils.ts";
import { criterionId, fences, stripBom } from "./markdown.ts";

export interface PlanTask { id: string; criteria: string[]; text: string; line: number }

const TASK = /^[-*]\s+\[[ xX]\]\s+(T\d+)\s+\(\s*(AC-\d+(?:\s*,\s*AC-\d+)*)\s*\)\s+(\S.*?)\s*$/;
const CONVERGENCE = /^##\s+Convergence\s+(\d+)\s*$/;

export function parsePlanTasks(text: string): PlanTask[] {
	const tasks: PlanTask[] = [], lines = stripBom(text).split(/\r?\n/), { fenced } = fences(lines);
	for (const [i, line] of lines.entries()) {
		const m = !fenced[i] && TASK.exec(line);
		if (m) tasks.push({ id: m[1], criteria: [...new Set(m[2].split(/\s*,\s*/).map((id) => criterionId(id)!))], text: m[3], line: i + 1 });
	}
	return tasks;
}

export function appendConvergence(text: string, gaps: readonly Gap[]): { text: string; n: number } {
	const eol = text.includes("\r\n") ? "\r\n" : "\n", source = stripBom(text).split(/\r?\n/);
	const n = Math.max(0, ...source.map((l) => Number(CONVERGENCE.exec(l)?.[1] ?? 0))) + 1;
	const { unclosed } = fences(source);
	const separator = unclosed ? (text.endsWith("\n") ? "" : eol) : !text || /\r?\n\r?\n$/.test(text) ? "" : text.endsWith("\n") ? eol : eol + eol;
	const lines = gaps.length ? gaps.map((gap) => {
		const ids = [...new Set(gap.criteria.map((id) => criterionId(id)).filter((id) => id !== undefined))];
		const other = gap.criteria.filter((id) => !criterionId(id) && collapseSpace(id)).map((id) => JSON.stringify(collapseSpace(id)));
		return `- ${collapseSpace(gap.kind)}${ids.length ? ` (${ids.join(", ")})` : ""}: ${collapseSpace(gap.text)}${other.length ? ` (other criteria: ${other.join(", ")})` : ""}`;
	}) : ["- No gaps."];
	return { text: text + separator + [...(unclosed ? [unclosed.marker, ""] : []), `## Convergence ${n}`, "", ...lines, ""].join(eol), n };
}
