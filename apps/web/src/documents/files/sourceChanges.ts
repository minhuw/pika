/**
 * What others changed in the text files of a local source folder (LaTeX / Typst / web), grouped by line into
 * `AgentChange` items anchored with `fileAnchor` (or `sourceAnchor` for a web folder's main HTML page) so editor
 * highlights and Keep/Revert route to the right tab.
 */
import { fileAnchor, lineOf, type SourceFile, sourceAnchor } from "@pika/docs-source";
import { type AgentChange, DOCUMENT_LIMITS, type DocAnchor, type EditPair, type EditText } from "@pika/documents";
import type * as Y from "yjs";
import { type Mark, withoutMarks } from "../../nodes/document-text";
import { changeDescription } from "../changeDescription";
import type { FileChange } from "./changes";

export interface SourceFileChange extends FileChange {
	fileKey: string;
	fileId: string;
}

export type SourceFileMarksInput =
	| {
			kind?: "file";
			file: SourceFile;
			fileKey: string;
			marks: readonly Mark[];
	  }
	| {
			kind: "web-main";
			doc: Y.Doc;
			path: string;
			fileId: string;
			text: Y.Text;
			fileKey: string;
			marks: readonly Mark[];
	  };

/** Nothing on the disk tells who wrote it. */
const AUTHOR = { kind: "agent" as const, agent: { sessionId: "disk", name: "Changed on disk" } };

interface Placed {
	mark: Mark;
	was: { from: number; to: number };
	startLine: number;
	endLine: number;
}

interface LineGroup {
	startLine: number;
	endLine: number;
	placed: Placed[];
}

const limited = (text: EditText | undefined): EditText | undefined =>
	text && text.text.length > DOCUMENT_LIMITS.editTextChars ? { text: text.text.slice(0, DOCUMENT_LIMITS.editTextChars), cut: true } : text;

function lineBounds(content: string, offset: number): { from: number; to: number } {
	const clamped = Math.max(0, Math.min(content.length, offset));
	const prevNl = clamped > 0 ? content.lastIndexOf("\n", clamped - 1) : -1;
	const from = prevNl < 0 ? 0 : prevNl + 1;
	const nextNl = content.indexOf("\n", clamped);
	const to = nextNl < 0 ? content.length : nextNl;
	return { from, to };
}

/** Builds and caches line-grouped `SourceFileChange` items across all tracked text files in a folder. */
export class SourceChanges {
	#known = new Map<string, { key: string; found: SourceFileChange }>();

	of(inputs: readonly SourceFileMarksInput[]): SourceFileChange[] {
		const found: SourceFileChange[] = [];
		const cap = DOCUMENT_LIMITS.pendingChanges;

		for (const input of inputs) {
			const { fileKey, marks } = input;
			const target =
				input.kind === "web-main"
					? {
							id: input.fileId,
							path: input.path,
							text: input.text,
							makeAnchor: (from: number, to: number): DocAnchor => sourceAnchor(input.doc, from, to),
						}
					: input.file.text
						? {
								id: input.file.id,
								path: input.file.path,
								text: input.file.text,
								makeAnchor: (from: number, to: number): DocAnchor => fileAnchor(input.file, from, to),
							}
						: undefined;
			if (!target || marks.length === 0) continue;
			const now = target.text.toString();
			const old = withoutMarks(now, marks);

			let shift = 0;
			const placed: Placed[] = marks.map((mark) => {
				const wasFrom = mark.from + shift;
				shift += mark.old.length - (mark.to - mark.from);
				const endOffset = mark.to > mark.from ? mark.to - 1 : mark.from;
				return {
					mark,
					was: { from: wasFrom, to: wasFrom + mark.old.length },
					startLine: lineOf(now, mark.from),
					endLine: lineOf(now, endOffset),
				};
			});

			const groups = groupByLine(placed);
			const remaining = cap - found.length;
			if (remaining <= 0) break;

			const shownCount = groups.length > remaining ? Math.max(0, remaining - 1) : groups.length;
			for (let i = 0; i < shownCount; i++) {
				found.push(buildGroupChange(target, fileKey, now, old, placed, groups[i]!));
			}
			if (shownCount < groups.length) {
				const restPlaced = groups.slice(shownCount).flatMap((group) => group.placed);
				found.push(buildRestChange(target, fileKey, now, restPlaced));
			}
		}

		if (found.length === 0) {
			this.#known.clear();
			return [];
		}

		const next = new Map<string, { key: string; found: SourceFileChange }>();
		const result: SourceFileChange[] = [];
		for (const each of found) {
			const cacheId = `${each.fileKey}:${each.change.id}`;
			const signature = JSON.stringify([each.fileKey, each.marks, each.change.edits]);
			const known = this.#known.get(cacheId);
			const entry = known?.key === signature ? known : { key: signature, found: each };
			next.set(cacheId, entry);
			result.push(entry.found);
		}
		this.#known = next;
		return result;
	}
}

function groupByLine(placed: readonly Placed[]): LineGroup[] {
	const groups: LineGroup[] = [];
	for (const each of placed) {
		const last = groups.at(-1);
		if (last && each.startLine <= last.endLine + 1) {
			last.endLine = Math.max(last.endLine, each.endLine);
			last.placed.push(each);
		} else {
			groups.push({ startLine: each.startLine, endLine: each.endLine, placed: [each] });
		}
	}
	return groups;
}

function widenAnchorRange(now: string, from: number, to: number): { from: number; to: number } | undefined {
	if (now.length === 0) return undefined;
	if (to > from) return { from, to };
	// Pure deletion (`from === to`): widen to at least 1 character on the same line so Monaco renders `.doc-mark-change`.
	const bounds = lineBounds(now, from);
	if (bounds.to > bounds.from) {
		let anchorFrom = Math.max(bounds.from, from - 1);
		let anchorTo = Math.min(bounds.to, to + 1);
		if (anchorFrom === anchorTo) {
			if (anchorTo < bounds.to) anchorTo++;
			else anchorFrom--;
		}
		return { from: anchorFrom, to: anchorTo };
	}
	const anchorFrom = Math.max(0, from - 1);
	const anchorTo = Math.min(now.length, to + 1);
	return anchorTo > anchorFrom ? { from: anchorFrom, to: anchorTo } : undefined;
}

interface AnchorTarget {
	id: string;
	path: string;
	makeAnchor: (from: number, to: number) => DocAnchor;
}

function buildGroupChange(
	target: AnchorTarget,
	fileKey: string,
	now: string,
	old: string,
	allPlaced: readonly Placed[],
	group: LineGroup,
): SourceFileChange {
	const first = group.placed[0]!;
	const last = group.placed.at(-1)!;
	const label = `${target.path}, line ${group.startLine}`;

	const oldAt = (offset: number, end: boolean): number => {
		let result = offset;
		for (const { mark } of allPlaced) {
			if (mark.to < offset || (mark.to === offset && (end || mark.from < mark.to))) {
				result += mark.old.length - (mark.to - mark.from);
			} else if (mark.from < offset) {
				result += mark.from - offset + (end ? mark.old.length : 0);
			} else {
				break;
			}
		}
		return Math.max(0, Math.min(old.length, result));
	};

	const allPureDeletions = group.placed.every(({ mark }) => mark.from === mark.to);
	const wholeLineDeletion =
		allPureDeletions &&
		(now.length === 0 ||
			((first.mark.from === 0 || now[first.mark.from - 1] === "\n") &&
				group.placed.every(({ mark }) => mark.old.endsWith("\n") || mark.from === now.length)));

	let beforeText: string;
	let afterText: string;
	if (wholeLineDeletion) {
		beforeText = old.slice(first.was.from, last.was.to).replace(/\n$/, "");
		afterText = "";
	} else {
		const startBounds = lineBounds(now, first.mark.from);
		const endOffset = last.mark.to > last.mark.from ? last.mark.to - 1 : last.mark.to;
		const endBounds = lineBounds(now, endOffset);
		const nowFrom = startBounds.from;
		const nowTo = endBounds.to;
		afterText = now.slice(nowFrom, nowTo);
		const wasFrom = Math.min(oldAt(nowFrom, false), first.was.from);
		const wasTo = Math.max(oldAt(nowTo, true), last.was.to);
		beforeText = old.slice(wasFrom, wasTo);
	}

	const kind: EditPair["kind"] =
		beforeText === "" && afterText !== "" ? "inserted" : beforeText !== "" && afterText === "" ? "deleted" : "replaced";
	const edit: EditPair = {
		kind,
		label,
		...(beforeText !== "" ? { before: limited({ text: beforeText }) } : {}),
		...(afterText !== "" ? { after: limited({ text: afterText }) } : {}),
	};

	const anchorRange = widenAnchorRange(now, first.mark.from, last.mark.to);
	const change: AgentChange = {
		id: first.mark.id,
		author: AUTHOR,
		turnId: String(first.mark.at),
		createdAt: Math.max(...group.placed.map(({ mark }) => mark.at)),
		summary: changeDescription([edit]),
		anchors: anchorRange ? [target.makeAnchor(anchorRange.from, anchorRange.to)] : [],
		edits: [edit],
		status: "pending",
		revertible: true,
	};

	return {
		change,
		marks: group.placed.map(({ mark }) => mark.id),
		fileKey,
		fileId: target.id,
	};
}

function buildRestChange(target: AnchorTarget, fileKey: string, now: string, placed: readonly Placed[]): SourceFileChange {
	const first = placed[0]!;
	const anchors = placed
		.map(({ mark }) => widenAnchorRange(now, mark.from, mark.to))
		.filter((range): range is { from: number; to: number } => range !== undefined)
		.map((range) => target.makeAnchor(range.from, range.to));
	return {
		fileKey,
		fileId: target.id,
		marks: placed.map(({ mark }) => mark.id),
		change: {
			id: first.mark.id,
			author: AUTHOR,
			turnId: String(first.mark.at),
			createdAt: Math.max(...placed.map(({ mark }) => mark.at)),
			summary: `${placed.length} more places changed`,
			anchors,
			status: "pending",
			revertible: true,
		},
	};
}
