/** What changed between an old version and the document now: calm line rows, per file for a folder document. */
import { latexMain, sourceFiles, typstMain } from "@pika/docs-source";
import { useEffect, useMemo, useState } from "react";
import type * as Y from "yjs";
import { cn } from "../components/ui";
import { Button } from "../components/ui/button";
import { MetaLine } from "../components/ui/status";

/** Unchanged lines shown around a change; the rest stays folded behind "Show unchanged lines". */
const CONTEXT_LINES = 2;
/** Most diff rows mounted at once, per file. Beyond it the rest is named, not drawn. */
export const MAX_DIFF_ROWS = 1_000;
/** Cells of the longest-common-subsequence table; past it the middle differs as one run. */
const MAX_CELLS = 4_000_000;

type DiffKind = "context" | "added" | "removed";

/** One rendered line of a diff. `oldLine`/`newLine` are 1-based numbers, absent on the side that has no line. */
export interface DiffRow {
	kind: DiffKind;
	text: string;
	oldLine?: number;
	newLine?: number;
}

/** How a file's presence changed, apart from its lines: an added or deleted empty file has no line rows. */
export type FilePresence = "added" | "removed" | "asset-changed";

export interface FileDiffGroup {
	/** File path for a folder document; undefined for a single text. */
	path?: string;
	rows: readonly DiffRow[];
	added: number;
	removed: number;
	/** Present when the file itself appeared, went away, or its asset changed. */
	presence?: FilePresence;
	/** Rows beyond `MAX_DIFF_ROWS` that were counted but not rendered. */
	truncated?: number;
	/** The file was the main file of the old version and no longer is. */
	mainChanged?: boolean;
}

interface PlainFile {
	path?: string;
	text: string;
	/** The id of the file's asset (a figure), when the file holds one instead of text. */
	assetId?: string;
}

/** The document kinds whose content is plain text lines: one text, or the files of a folder document. */
export function isLineDiffType(type: string): boolean {
	return type === "text" || type === "latex" || type === "typst" || type === "web";
}

const mainPathOf = (doc: Y.Doc, type: string): string | undefined => {
	if (type === "latex") return latexMain(doc)?.path;
	if (type === "typst") return typstMain(doc)?.path;
	return undefined;
};

/** The plain texts of a document version: one text, or each file of a folder document. */
export function plainFilesOf(doc: Y.Doc, type: string): PlainFile[] {
	if (type === "latex" || type === "typst") {
		return sourceFiles(doc).map((file) => ({
			path: file.path,
			text: file.text?.toString() ?? "",
			...(file.asset ? { assetId: file.asset.id } : {}),
		}));
	}
	if (type === "web") {
		// The page is one HTML source; its assets map names figures apart from the text.
		return [{ text: doc.getText("source").toString() }];
	}
	if (type === "text") {
		// The declared root, read even when an initially blank snapshot never created it: absent is "".
		// A created root named otherwise (a test module's body) counts when it exists.
		const text = doc.getText("source");
		if (text.length > 0 || !doc.share.has("body")) return [{ text: text.toString() }];
		return [{ text: doc.getText("body").toString() }];
	}
	return [];
}

/** Lines without their ends, so an empty text has no lines and a trailing newline is not a line of its own. */
const splitLines = (text: string): string[] => (text === "" ? [] : text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n"));

/** Line-level diff of two texts by longest common subsequence, the same shape `letterHunks` builds. */
export function diffLines(before: string, after: string): DiffRow[] {
	if (before === after) return splitLines(before).map((text, index) => ({ kind: "context", text, oldLine: index + 1, newLine: index + 1 }));
	const a = splitLines(before);
	const b = splitLines(after);
	// The equal head and tail stay context however large the texts are; only the middle is compared.
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
		endA--;
		endB--;
	}
	const rows: DiffRow[] = [];
	for (let i = 0; i < start; i++) rows.push({ kind: "context", text: a[i]!, oldLine: i + 1, newLine: i + 1 });
	let i = start;
	let j = start;
	for (const [x, y] of lcsPairs(a.slice(start, endA), b.slice(start, endB))) {
		while (i < start + x) rows.push({ kind: "removed", text: a[i]!, oldLine: i + 1 }), i++;
		while (j < start + y) rows.push({ kind: "added", text: b[j]!, newLine: j + 1 }), j++;
		rows.push({ kind: "context", text: a[start + x]!, oldLine: start + x + 1, newLine: start + y + 1 });
		i = start + x + 1;
		j = start + y + 1;
	}
	while (i < endA) rows.push({ kind: "removed", text: a[i]!, oldLine: i + 1 }), i++;
	while (j < endB) rows.push({ kind: "added", text: b[j]!, newLine: j + 1 }), j++;
	for (let k = 0; k < a.length - endA; k++)
		rows.push({ kind: "context", text: a[endA + k]!, oldLine: endA + k + 1, newLine: endB + k + 1 });
	return rows;
}

/** Pairs of equal lines, a longest common part. Over the cell budget the whole runs differ as one. */
function lcsPairs(a: readonly string[], b: readonly string[]): [number, number][] {
	const [rows, columns] = [a.length, b.length];
	if (rows === 0 || columns === 0 || rows * columns > MAX_CELLS) return [];
	const width = columns + 1;
	const common = new Uint32Array((rows + 1) * width);
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = columns - 1; j >= 0; j--) {
			common[i * width + j] =
				a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
		}
	}
	const pairs: [number, number][] = [];
	for (let i = 0, j = 0; i < rows && j < columns; ) {
		if (a[i] === b[j]) pairs.push([i++, j++]);
		else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) i++;
		else j++;
	}
	return pairs;
}

/** Keep `CONTEXT_LINES` of unchanged lines around each change; undefined where a long unchanged run is folded away. */
function visible(rows: readonly DiffRow[], showAll: boolean): readonly (DiffRow | undefined)[] {
	if (showAll) return rows;
	const keep = new Array<boolean>(rows.length).fill(false);
	rows.forEach((row, index) => {
		if (row.kind === "context") return;
		for (let near = Math.max(0, index - CONTEXT_LINES); near <= Math.min(rows.length - 1, index + CONTEXT_LINES); near++) keep[near] = true;
	});
	const out: (DiffRow | undefined)[] = [];
	rows.forEach((row, index) => {
		if (keep[index]) out.push(row);
		else if (out.length === 0 || out[out.length - 1] !== undefined) out.push(undefined);
	});
	return out;
}

function lineNumber(row: DiffRow): string {
	const old = row.oldLine === undefined ? "" : String(row.oldLine);
	const now = row.newLine === undefined ? "" : String(row.newLine);
	return old === now ? old : `${old} ${now}`.trim();
}

/** The diff of one text document (or one file of a folder document), folding long unchanged runs. */
export function DiffLines({ rows, showAll }: { rows: readonly DiffRow[]; showAll: boolean }) {
	const shown = visible(rows, showAll);
	const capped = shown.length > MAX_DIFF_ROWS ? shown.slice(0, MAX_DIFF_ROWS) : shown;
	const hidden = shown.length - capped.length;
	return (
		<div className="font-mono text-ui" data-diff-lines="">
			{capped.map((row, index) =>
				row === undefined ? (
					<div key={`fold-${index}`} className="flex items-center gap-2 px-2 py-0.5 text-meta text-faint" data-diff-fold="">
						<span className="w-12 shrink-0 text-right tabular-nums" aria-hidden="true">
							···
						</span>
						<span className="min-w-0">Unchanged lines folded</span>
					</div>
				) : (
					<div
						key={`${index}:${row.oldLine ?? ""}:${row.newLine ?? ""}`}
						className={cn(
							"flex items-start gap-2 px-2 py-px",
							row.kind === "added" && "bg-green-soft text-green",
							row.kind === "removed" && "bg-red-soft text-red",
							row.kind === "context" && "text-muted",
						)}
						data-diff-row={row.kind}
					>
						<span className="w-12 shrink-0 text-right text-meta text-faint tabular-nums" aria-hidden="true">
							{lineNumber(row)}
						</span>
						<span className="w-3 shrink-0 text-center select-none" aria-hidden="true">
							{row.kind === "added" ? "+" : row.kind === "removed" ? "−" : ""}
						</span>
						<span className={cn("min-w-0 whitespace-pre-wrap break-words", row.kind === "removed" && "line-through decoration-red/60")}>
							{row.text || " "}
						</span>
					</div>
				),
			)}
			{hidden > 0 && (
				<p className="px-4 py-1 text-ui text-muted" data-diff-truncated="">
					{hidden} more lines not shown
				</p>
			)}
		</div>
	);
}

const PRESENCE_WORDS: Record<FilePresence, string> = {
	added: "File added",
	removed: "File removed",
	"asset-changed": "Figure changed",
};

const diffOf = (oldText: string, newText: string, showAll: boolean): FileDiffGroup => {
	const rows = diffLines(oldText, newText);
	const shown = visible(rows, showAll);
	const truncated = Math.max(0, shown.length - MAX_DIFF_ROWS);
	return {
		rows: shown.filter((row): row is DiffRow => row !== undefined),
		added: rows.filter((row) => row.kind === "added").length,
		removed: rows.filter((row) => row.kind === "removed").length,
		...(truncated > 0 && { truncated }),
	};
};

/**
 * The changes from `oldDoc` to `currentDoc`, one group per file of a folder document.
 * A file only in the old version shows as removed, one only now as added; an asset file that
 * changed shows its figure, and a changed main file is marked, apart from the line rows.
 */
export function fileDiffs(oldDoc: Y.Doc, currentDoc: Y.Doc, type: string): FileDiffGroup[] {
	const before = plainFilesOf(oldDoc, type);
	const now = plainFilesOf(currentDoc, type);
	const byPath = new Map(now.map((file) => [file.path, file]));
	const oldMain = mainPathOf(oldDoc, type);
	const groups: FileDiffGroup[] = [];
	const mark = (group: FileDiffGroup, oldFile: PlainFile | undefined, newFile: PlainFile | undefined): FileDiffGroup => {
		const presence: FilePresence | undefined =
			oldFile === undefined
				? "added"
				: newFile === undefined
					? "removed"
					: oldFile.assetId !== newFile.assetId
						? "asset-changed"
						: undefined;
		const isMain = group.path !== undefined && group.path === oldMain;
		return {
			...group,
			...(presence && { presence }),
			...(isMain && (group.path === mainPathOf(currentDoc, type) ? {} : { mainChanged: true })),
		} as FileDiffGroup;
	};
	for (const file of before) {
		const current = file.path === undefined ? now[0] : byPath.get(file.path);
		groups.push(mark({ path: file.path, ...diffOf(file.text, current?.text ?? "", true) }, file, current));
	}
	for (const file of now)
		if (file.path !== undefined && !before.some((old) => old.path === file.path))
			groups.push(mark({ path: file.path, ...diffOf("", file.text, true) }, undefined, file));
	return groups;
}

/** The diff at one live revision of the current document; the revision only clocks the recomputation. */
function fileDiffsAtRevision(oldDoc: Y.Doc, currentDoc: Y.Doc, type: string, _revision: number): FileDiffGroup[] {
	return fileDiffs(oldDoc, currentDoc, type);
}

export function HistoryDiffView({
	oldDoc,
	currentDoc,
	type,
	versionTitle,
	readOnly,
	restoring,
	onRestore,
}: {
	oldDoc: Y.Doc;
	currentDoc: Y.Doc;
	type: string;
	versionTitle: string;
	readOnly: boolean;
	restoring: boolean;
	onRestore: () => void;
}) {
	const [showAll, setShowAll] = useState(false);
	/** Bumped by every live edit of the document while this view is open, so the diff never goes stale. */
	const [liveRevision, setLiveRevision] = useState(0);
	useEffect(() => {
		const bump = () => setLiveRevision((now) => now + 1);
		currentDoc.on("update", bump);
		return () => {
			currentDoc.off("update", bump);
		};
	}, [currentDoc]);
	// The snapshot cannot change; the document can. The revision is the memo's clock
	// for the live side; the React Compiler may drop a dep a manual memo never reads, so
	// the revision is passed as an argument the factory acts on.
	const groups = useMemo(() => fileDiffsAtRevision(oldDoc, currentDoc, type, liveRevision), [oldDoc, currentDoc, type, liveRevision]);
	const added = groups.reduce((sum, group) => sum + group.added, 0);
	const removed = groups.reduce((sum, group) => sum + group.removed, 0);
	const presenceCount = groups.filter((group) => group.presence !== undefined).length;
	const identical = added === 0 && removed === 0 && presenceCount === 0;

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-history-diff="">
			<div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2">
				<div className="min-w-0 flex-1">
					<p className="truncate text-ui text-ink">Changes from this version</p>
					<MetaLine items={[versionTitle, identical ? "No differences from current version" : `${added} added · ${removed} removed`]} />
				</div>
				{!identical && (
					<Button type="button" size="sm" variant="ghost" onClick={() => setShowAll((now) => !now)} data-show-all-lines="">
						{showAll ? "Fold unchanged lines" : "Show unchanged lines"}
					</Button>
				)}
				{!readOnly && (
					<Button
						type="button"
						size="sm"
						variant="primary"
						disabled={restoring || identical}
						onClick={onRestore}
						data-restore-this-version=""
					>
						{restoring ? "Restoring…" : "Restore this version"}
					</Button>
				)}
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto py-2">
				{identical ? (
					<p className="px-4 py-6 text-center text-talk text-muted" data-diff-identical="">
						No differences from current version
					</p>
				) : (
					groups
						.filter((group) => group.added > 0 || group.removed > 0 || group.presence !== undefined)
						.map((group) => (
							<section key={group.path ?? "document"} className="mb-3" data-diff-file={group.path}>
								{group.path !== undefined && (
									<div className="flex items-center gap-2 px-4 py-1">
										<span className="truncate font-mono text-ui text-ink">{group.path}</span>
										<MetaLine
											className="shrink-0"
											items={[
												group.presence ? PRESENCE_WORDS[group.presence] : undefined,
												`${group.added} added`,
												`${group.removed} removed`,
												group.mainChanged ? "No longer the main file" : undefined,
											]}
										/>
									</div>
								)}
								{(group.added > 0 || group.removed > 0 || group.presence === undefined) && (
									<DiffLines rows={group.rows} showAll={showAll} />
								)}
								{group.truncated !== undefined && group.truncated > 0 && (
									<p className="px-4 py-1 text-ui text-muted" data-diff-truncated="">
										{group.truncated} more lines not shown
									</p>
								)}
							</section>
						))
				)}
			</div>
		</div>
	);
}
