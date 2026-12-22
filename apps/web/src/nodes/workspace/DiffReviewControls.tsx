import { Plus, X } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { cx } from "../../components/ui";
import { NodeRequestError } from "../channel";
import { sanitize, type Expected } from "../contract";
import type { DiffTab, EditorStore } from "../editor";
import { baseName, normalizePosixPath } from "../files";
import { formatReviewCommentsPrompt, revertSingleHunk, type DiffHunk, type ReviewComment } from "./reviewComments";

const HUNK_BTN_CLASS =
	"inline-flex h-[16px] items-center rounded-[4px] px-1 font-medium text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-45";
const NOTE_INPUT_CLASS =
	"h-6 rounded-[5px] border border-line bg-[var(--ws-inset,var(--color-page))] text-ink outline-none focus:border-accent";
const PRIMARY_CHIP_BTN = "inline-flex h-6 items-center rounded-[5px] bg-ink text-[11.5px] font-medium text-page transition-opacity hover:opacity-85";

const formatRange = (start: number, end: number) => (end > start ? `${start}-${end}` : String(start));
const formatHunkRange = (hunk: DiffHunk) => {
	const start = Math.max(1, hunk.newStart);
	return `L${formatRange(start, hunk.newCount > 1 ? start + hunk.newCount - 1 : start)}`;
};

export async function applyDiffHunkRevert(store: EditorStore, tab: DiffTab, hunk: DiffHunk): Promise<boolean> {
	const nextText = revertSingleHunk(tab.original, tab.modified, hunk);
	if (nextText === tab.modified) return false;

	const openFileKey = `file:${normalizePosixPath(tab.path)}`;
	const openFileTab = store.tab(openFileKey);
	if (openFileTab?.kind === "file" && openFileTab.body.kind === "text") {
		store.replaceRawText(openFileKey, nextText);
		const saved = await store.save(openFileKey);
		if (saved !== "saved") {
			throw new Error(saved === "conflict" ? "File changed on disk before hunk revert could be saved." : "Could not save reverted hunk.");
		}
		await store.refreshDiff(tab.key);
		return true;
	}

	const files = store.files;
	if (!files) throw new Error("The node is not connected.");

	let expected: Expected;
	try {
		const { stat } = await files.read(tab.path);
		expected =
			typeof stat.hash === "string" && /^[0-9a-f]{64}$/.test(stat.hash)
				? { hash: stat.hash }
				: { mtimeMs: stat.mtimeMs, size: stat.size };
	} catch (error) {
		if (error instanceof NodeRequestError && error.code === "not_found") expected = { absent: true };
		else throw error;
	}

	await files.request("fs.write", { path: tab.path, encoding: "utf8", data: nextText, expected });
	await store.refreshDiff(tab.key);
	return true;
}

export interface DiffHunkInlineControlsProps {
	hunks: readonly DiffHunk[];
	keptIds: ReadonlySet<string>;
	canRevert: boolean;
	revertingId: string | null;
	onKeep: (hunk: DiffHunk) => void;
	onRevert: (hunk: DiffHunk) => void;
}

export function DiffHunkInlineControls({ hunks, keptIds, canRevert, revertingId, onKeep, onRevert }: DiffHunkInlineControlsProps) {
	if (hunks.length === 0) return null;
	const pending = hunks.filter((hunk) => !keptIds.has(hunk.id));
	if (pending.length === 0) {
		return (
			<span className="inline-flex h-6 shrink-0 items-center rounded-full bg-[var(--ws-subtle,var(--color-soft))] px-2 text-[11px] text-subtle" data-diff-all-kept="">
				All hunks kept
			</span>
		);
	}

	const visible = pending.slice(0, 2);
	const remaining = pending.length - visible.length;
	return (
		<div className="flex min-w-0 items-center gap-1 overflow-hidden" data-diff-hunks="">
			{visible.map((hunk) => (
				<span
					key={hunk.id}
					data-diff-hunk={hunk.id}
					className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[5px] bg-[var(--ws-subtle,var(--color-soft))] pr-1 pl-1.5 text-[11px]"
				>
					<span className="font-mono text-subtle tnum">{formatHunkRange(hunk)}</span>
					<button type="button" disabled={revertingId !== null} onClick={() => onKeep(hunk)} data-hunk-keep={hunk.id} className={HUNK_BTN_CLASS}>
						Keep
					</button>
					<button
						type="button"
						disabled={!canRevert || revertingId !== null}
						onClick={() => onRevert(hunk)}
						data-hunk-revert={hunk.id}
						title={canRevert ? "Revert this hunk back to original" : "Unstage file to revert hunk on disk"}
						className={HUNK_BTN_CLASS}
					>
						{revertingId === hunk.id ? "Reverting…" : "Revert"}
					</button>
				</span>
			))}
			{remaining > 0 && <span className="shrink-0 text-[11px] text-subtle tnum">+{remaining}</span>}
		</div>
	);
}

export interface InlineReviewNoteComposerProps {
	file: string;
	defaultStartLine: number;
	defaultEndLine: number;
	defaultSnippet?: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onAddComment: (comment: ReviewComment) => void;
}

export function ReviewNoteTrigger({ open, onToggle }: { open: boolean; onToggle: () => void }) {
	return (
		<button
			type="button"
			aria-expanded={open}
			data-add-review-note=""
			data-active={open ? "true" : undefined}
			onClick={onToggle}
			className="inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] ws-ghost"
		>
			<Plus size={12} strokeWidth={1.5} aria-hidden="true" className="shrink-0" />
			<span>Review note</span>
		</button>
	);
}

export function InlineReviewNoteComposer({
	file, defaultStartLine, defaultEndLine, defaultSnippet, open, onOpenChange, onAddComment,
}: InlineReviewNoteComposerProps) {
	const [lineDraft, setLineDraft] = useState(() => formatRange(defaultStartLine, defaultEndLine));
	const [text, setText] = useState("");

	useEffect(() => {
		if (open) setLineDraft(formatRange(defaultStartLine, defaultEndLine));
	}, [open, defaultStartLine, defaultEndLine]);

	if (!open) return null;

	const handleSubmit = (event: FormEvent) => {
		event.preventDefault();
		const cleanText = text.trim();
		if (!cleanText) return;
		const match = /^\s*(\d+)(?:\s*[-–:]\s*(\d+))?\s*$/.exec(lineDraft);
		const startLine = match ? Math.max(1, Number.parseInt(match[1]!, 10)) : Math.max(1, defaultStartLine);
		const endLine = match ? (match[2] ? Math.max(startLine, Number.parseInt(match[2], 10)) : startLine) : Math.max(defaultStartLine, defaultEndLine);
		onAddComment({
			id: `rc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
			file,
			startLine,
			endLine,
			...(defaultSnippet?.trim() ? { snippet: defaultSnippet.trim() } : {}),
			text: cleanText,
			createdAt: Date.now(),
		});
		setText("");
		onOpenChange(false);
	};

	return (
		<form
			onSubmit={handleSubmit}
			data-review-note-composer=""
			className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-[var(--ws-subtle,var(--color-soft))] px-3 py-1.5 text-[12px]"
		>
			<label className="inline-flex items-center gap-1 text-[11.5px] text-subtle">
				<span>Lines</span>
				<input
					type="text"
					value={lineDraft}
					onChange={(event) => setLineDraft(event.target.value)}
					aria-label="Review note line range"
					data-review-note-line=""
					className={cx(NOTE_INPUT_CLASS, "w-16 px-1.5 font-mono text-[11.5px]")}
				/>
			</label>
			<input
				type="text"
				value={text}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						onOpenChange(false);
					}
				}}
				placeholder={`Add review note for ${sanitize(baseName(file))}…`}
				aria-label="Review note"
				data-review-note-input=""
				className={cx(NOTE_INPUT_CLASS, "min-w-[200px] flex-1 px-2 text-[12px] placeholder:text-subtle")}
			/>
			<button type="submit" disabled={text.trim().length === 0} data-review-note-submit="" className={cx(PRIMARY_CHIP_BTN, "px-2.5 disabled:opacity-35")}>
				Add note
			</button>
			<button type="button" onClick={() => onOpenChange(false)} className="inline-flex h-6 items-center rounded-[5px] px-2 text-[11.5px] ws-ghost">
				Cancel
			</button>
		</form>
	);
}

export interface ReviewCommentsCardProps {
	comments: readonly ReviewComment[];
	onRemoveComment: (id: string) => void;
	onClearComments?: () => void;
	onSendToAgent: (prompt: string) => void | Promise<void>;
	sending?: boolean;
	className?: string;
}

export function ReviewCommentsCard({ comments, onRemoveComment, onClearComments, onSendToAgent, sending = false, className }: ReviewCommentsCardProps) {
	if (comments.length === 0) return null;

	return (
		<section
			aria-label={`Review notes (${comments.length})`}
			data-review-comments-card=""
			className={cx(
				"ws-float-card flex w-[300px] max-w-[calc(100%-24px)] flex-col gap-2 rounded-[10px] border border-line bg-[var(--ws-inset,var(--color-page))] p-2.5 text-[12px] text-ink",
				className,
			)}
		>
			<div className="flex items-center justify-between gap-2">
				<span className="font-medium text-ink tnum">Review notes ({comments.length})</span>
				<div className="flex items-center gap-1">
					{onClearComments && (
						<button type="button" disabled={sending} onClick={onClearComments} data-clear-review-comments="" className="inline-flex h-6 items-center rounded-[5px] px-1.5 text-[11px] ws-ghost disabled:opacity-45">
							Clear
						</button>
					)}
					<button
						type="button"
						disabled={sending}
						onClick={() => {
							const prompt = formatReviewCommentsPrompt(comments);
							if (prompt) void onSendToAgent(prompt);
						}}
						data-send-review-comments=""
						className={cx(PRIMARY_CHIP_BTN, "px-2 disabled:opacity-40")}
					>
						{sending ? "Sending…" : "Send to Agent"}
					</button>
				</div>
			</div>

			<ul className="max-h-40 space-y-1 overflow-y-auto">
				{comments.map((comment) => {
					const loc = sanitize(`${baseName(comment.file)}:L${formatRange(comment.startLine, comment.endLine)}`);
					return (
						<li key={comment.id} data-review-comment-item={comment.id} className="flex items-start gap-1.5 rounded-[6px] bg-[var(--ws-subtle,var(--color-soft))] px-2 py-1.5">
							<div className="min-w-0 flex-1">
								<div className="truncate font-mono text-[11px] text-subtle">{loc}</div>
								<div className="line-clamp-2 text-[12px] text-ink">{sanitize(comment.text)}</div>
							</div>
							<button
								type="button"
								disabled={sending}
								onClick={() => onRemoveComment(comment.id)}
								aria-label={`Remove review note on ${loc}`}
								data-remove-review-comment={comment.id}
								className="inline-flex size-5 shrink-0 items-center justify-center rounded-[4px] text-subtle hover:bg-hover hover:text-ink disabled:opacity-45"
							>
								<X size={11} strokeWidth={1.6} aria-hidden="true" className="shrink-0" />
							</button>
						</li>
					);
				})}
			</ul>
		</section>
	);
}
