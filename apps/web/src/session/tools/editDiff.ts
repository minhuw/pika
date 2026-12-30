import { type DiffLine, diffLines, summarizeDiffLines, unifiedDiffFromLines } from "../../lib/diff";
import type { ToolCall } from "../../lib/types";

export interface EditPair {
	oldText: string;
	newText: string;
}

export interface DiffStats {
	added: number;
	removed: number;
}

export interface ComputedEditPairDiff {
	pair: EditPair;
	before: string;
	after: string;
	stats: DiffStats;
	unified: DiffLine[];
}

export function args(call: ToolCall): Record<string, unknown> {
	return call.arguments && typeof call.arguments === "object" ? call.arguments : {};
}

export function argString(call: ToolCall, ...names: string[]): string | undefined {
	const values = args(call);
	for (const name of names) {
		const value = values[name];
		if (typeof value === "string") return value;
	}
	return undefined;
}

export function argNumber(call: ToolCall, ...names: string[]): number | undefined {
	const values = args(call);
	for (const name of names) {
		const value = values[name];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return undefined;
}

export function lineCount(text: string): number {
	return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

export function toolPath(call: ToolCall): string | undefined {
	const direct = argString(call, "path", "file_path", "filePath", "target_file", "file");
	if (direct) return direct;
	const values = args(call);
	if (Array.isArray(values.edits)) {
		for (const item of values.edits) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			for (const key of ["path", "file_path", "filePath", "file"]) {
				if (typeof rec[key] === "string" && rec[key].trim()) return rec[key].trim();
			}
		}
	}
	return undefined;
}

export function readRange(offset: number | undefined, limit: number | undefined): string | undefined {
	if (offset === undefined && limit === undefined) return undefined;
	const start = offset ?? 1;
	return limit !== undefined ? `lines ${start}–${start + limit - 1}` : `from line ${start}`;
}

export function editPairs(call: ToolCall): EditPair[] {
	const values = args(call);
	if (Array.isArray(values.edits)) {
		return values.edits
			.filter((edit): edit is Record<string, unknown> => !!edit && typeof edit === "object")
			.map((edit) => ({
				oldText: typeof edit.oldText === "string" ? edit.oldText : String(edit.old_string ?? ""),
				newText: typeof edit.newText === "string" ? edit.newText : String(edit.new_string ?? ""),
			}));
	}
	const oldText = argString(call, "oldText", "old_string");
	const newText = argString(call, "newText", "new_string");
	return oldText !== undefined || newText !== undefined ? [{ oldText: oldText ?? "", newText: newText ?? "" }] : [];
}

export function countEditDiff(pairs: readonly EditPair[]): DiffStats {
	let added = 0;
	let removed = 0;
	for (const pair of pairs) {
		const stats = summarizeDiffLines(diffLines(pair.oldText, pair.newText));
		added += stats.added;
		removed += stats.removed;
	}
	return { added, removed };
}

const normalizeEditSnippet = (text: string): string => (text === "" || text.endsWith("\n") ? text : `${text}\n`);

/** Computes per-pair normalized before/after, diff stats, and unified diff lines in a single Myers pass. */
export function computeEditPairsDiff(
	pairs: readonly EditPair[],
	context = 3,
): {
	items: ComputedEditPairDiff[];
	total: DiffStats;
} {
	let added = 0;
	let removed = 0;
	const items = pairs.map((pair) => {
		const before = normalizeEditSnippet(pair.oldText);
		const after = normalizeEditSnippet(pair.newText);
		const full = diffLines(before, after);
		const stats = summarizeDiffLines(full);
		added += stats.added;
		removed += stats.removed;
		return {
			pair,
			before,
			after,
			stats,
			unified: unifiedDiffFromLines(full, context),
		};
	});
	return { items, total: { added, removed } };
}
