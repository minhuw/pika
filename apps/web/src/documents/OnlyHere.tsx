/**
 * What the owner wrote and only this device has, in a document of any type: what the server refused, and all of it once the document
 * was deleted elsewhere. It is listed in one place, each text once, to be read, copied, and let go. A table adds its cells and pages.
 */
import { type ConnectionState, createStore, type DocumentSession, type LostText, type RefusedComment, type Store } from "@pika/documents";
import { docAddress, singleCellOf, type TableItem } from "@pika/documents/browser";
import type { Outbox, OutboxError } from "@pika/outbox";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { Callout, ConfirmDialog, cn } from "../components/ui";
import { Button } from "../components/ui/button";
import { useCopyFeedback } from "../lib/clipboard";
import { discardFieldEntry, type ReturnedFieldEntry } from "../lib/useField";
import { sanitize } from "../nodes/contract";
import { type Draft, type DraftBook, draftName, draftsOfSession } from "./drafts";
import { useStore, useStorePart } from "./hooks";
import { useComposing } from "./modes/table/composing";
import { sessionHolderOf, useReturnedFields } from "./sessionHolder";
import { shorten } from "./shorten";

export interface Kept {
	/** "Page of “Library”" */
	label: string;
	/** The same in a sentence: "on the page of “Library”". */
	place: string;
	/** Empty for what has none, as a deletion. */
	text: string;
	/** Why there is no text to read, or that it is not even stored here. */
	problem?: string;
	/** Of a paste, whose text is copied and not shown. Without `text` it is not on this device. */
	paste?: { what: string; text: string | undefined };
}
export interface Left extends Kept {
	id: string;
	discard(): void;
}

export const isDeleted = ({ state, error }: Pick<ConnectionState, "state" | "error">): boolean =>
	state === "rejected" && error?.code === "deleted";

const NONE: Store<readonly never[]> = createStore<readonly never[]>([]);
/** Optional override for tests; defaults to `draftsOfSession(session)`. */
export const UnpostedContext = createContext<DraftBook | undefined>(undefined);
const NOTHING: readonly Draft[] = [];
/**
 * They are listed and counted only once the document was deleted. Until then each has its field or card in the document, says there that
 * it was not posted, and is no edit of the document yet.
 */
export function useUnpostedLeft(session: DocumentSession): readonly Draft[] {
	const book = useContext(UnpostedContext) ?? draftsOfSession(session);
	const drafts = useStore(book.all);
	return useStorePart(session.connection, isDeleted) ? drafts : NOTHING;
}

export interface DocumentOutboxCounts {
	readonly drafts: number;
	readonly cells: number;
	readonly fields: number;
}
const ZERO_COUNTS: DocumentOutboxCounts = { drafts: 0, cells: 0, fields: 0 };

/** Single read-only `outbox.list()` scan for a document's delete confirmation dialog (never opens a holder). */
export function useDocumentOutboxCounts(outbox: Outbox | undefined, documentId: string): DocumentOutboxCounts {
	const address = docAddress(documentId);
	const [counts, setCounts] = useState<DocumentOutboxCounts>(ZERO_COUNTS);
	useEffect(() => {
		if (!outbox) return setCounts(ZERO_COUNTS);
		let active = true;
		void outbox
			.list()
			.then((listings) => {
				if (!active) return;
				const item = listings.find((l) => l.address === address);
				if (!item) return setCounts(ZERO_COUNTS);
				let drafts = 0;
				let cells = 0;
				let fields = 0;
				for (const e of item.entries) {
					if (e.theirs || e.state === "confirmed") continue;
					if (e.kind === "draft") drafts++;
					else if (
						e.state === "returned" &&
						(e.kind === "cell" ||
							(e.kind === "table" &&
								typeof e.data === "object" &&
								e.data !== null &&
								"table" in e.data &&
								singleCellOf((e.data as { table: TableItem }).table) !== undefined))
					) {
						cells++;
					} else if (e.state === "returned" && (e.kind === "field" || e.kind === "title")) {
						fields++;
					}
				}
				setCounts({ drafts, cells, fields });
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, [outbox, address]);
	return counts;
}

const NAMES = { new: "Comment", reply: "Reply", edit: "Changed comment", other: "An edit without text" } as const;
const about = (name: string, words: string | undefined, text: string): Kept => {
	const on = words ? ` on “${shorten(sanitize(words))}”` : "";
	return { label: name + on, place: `in a ${name.toLowerCase()}${on}`, text: sanitize(text) };
};
export const keptComment = ({ kind, quote, text }: RefusedComment): Kept =>
	kind === "other" ? { label: NAMES.other, place: "", text: "" } : about(NAMES[kind], quote, text);
export function keptUnposted(draft: Draft): Kept {
	const kept = about(draftName(draft), draft.anchor.quote || draft.anchor.label, draft.text);
	return { ...kept, label: `${kept.label} · Not posted` };
}
export const useRefusedComments = (session: DocumentSession): readonly RefusedComment[] =>
	useStore<readonly RefusedComment[]>(session.refusedComments ?? NONE);

const keptLost = ({ text }: LostText): Kept => ({ label: "Text in something that was deleted elsewhere", place: "in something that was deleted elsewhere", text: sanitize(text) });
const useLostTexts = (session: DocumentSession): readonly LostText[] => useStore<readonly LostText[]>(session.lostTexts ?? NONE);

const keptField = ({ label, text }: Pick<ReturnedFieldEntry, "label" | "text">): Kept => ({ label: sanitize(label), place: `as “${sanitize(label)}”`, text: sanitize(text) });

const NO_ERRORS: readonly OutboxError[] = [];
export function useOutboxErrors(session: DocumentSession): readonly OutboxError[] {
	const all = useStore<readonly OutboxError[]>(session.outbox?.errors ?? NONE);
	const address = docAddress(session.id);
	const own = all.filter((e) => e.address === address);
	return own.length === 0 ? NO_ERRORS : own;
}

const keptOutboxError = (error: OutboxError): Kept => ({
	label: `Unsaved entry ${sanitize(error.id)}`,
	place: `in entry ${sanitize(error.id)}`,
	text: sanitize(error.words),
	problem: sanitize(error.reason),
});

/** What a document of any type can have. `drafts`: also where the server has not said that it was deleted, as when nothing else of it is here. */
export function useLeft(session: DocumentSession, withDrafts = false): Left[] {
	const comments = useRefusedComments(session);
	const lost = useLostTexts(session);
	const outboxErrors = useOutboxErrors(session);
	const drafts = useContext(UnpostedContext) ?? draftsOfSession(session);
	const all = useStore(drafts.all);
	const unposted = useUnpostedLeft(session);
	const outboxFields = useReturnedFields(session);
	const holderRef = sessionHolderOf(session);
	return [
		...comments.map((comment) => ({ id: comment.id, ...keptComment(comment), discard: () => session.discardRefusedComment?.(comment.id) })),
		...lost.map((text) => ({ id: text.id, ...keptLost(text), discard: () => session.discardLostText?.(text.id) })),
		...outboxErrors.map((err) => ({ id: err.id, ...keptOutboxError(err), discard: () => session.holder?.get().dismissError(err.id) })),
		...outboxFields.map((entry) => ({ id: entry.id, ...keptField(entry), discard: () => void discardFieldEntry(holderRef, entry.id) })),
		...(withDrafts ? all : unposted).map((draft) => ({ id: draft.id, ...keptUnposted(draft), discard: () => drafts.remove(draft.id) })),
	];
}

/** In the message over the document: how many are listed below, and a way to let go of all. */
export function LeftCount({ left, nothing }: { left: readonly Left[]; nothing?: string }) {
	const [asking, setAsking] = useState(false);
	const mark = useRef<HTMLSpanElement>(null);
	// Nothing is listed until the last characters of an input method are here, so nothing is said of them.
	const composing = useComposing(true);
	const count = left.length;
	return (
		<span ref={mark}>
			{composing
				? null
				: count === 0
					? nothing
					: count === 1
						? "The edit below is only on this device."
						: `The ${count} edits below are only on this device.`}
			{!composing && count > 1 && (
				<Button size="sm" variant="outline" className="ml-2" onClick={() => setAsking(true)} data-discard-all="">
					Discard all…
				</Button>
			)}
			{asking && (
				<ConfirmDialog
					title={`Discard all ${count} edits?`}
					confirmLabel="Discard all"
					onCancel={() => setAsking(false)}
					onConfirm={() => {
						const area = mark.current?.closest("[data-document-canvas-area]");
						setAsking(false);
						for (const { discard } of left) discard();
						requestAnimationFrame(() => area?.querySelector<HTMLElement>("[data-only-here]")?.focus({ preventScroll: true }));
					}}
				>
					They are stored only on this device. After this they are gone.
				</ConfirmDialog>
			)}
		</span>
	);
}

/** All that is left of a deleted document. `isWhole`: in place of its content. */
export function LeftList({ left, isWhole = false }: { left: readonly Left[]; isWhole?: boolean }) {
	const [asking, setAsking] = useState<Left>();
	const list = useRef<HTMLElement>(null);
	return (
		<section
			ref={list}
			tabIndex={-1}
			aria-label="Only on this device"
			className={cn(
				"overflow-y-auto bg-page outline-none",
				isWhole ? "min-h-0 flex-1 py-2" : left.length > 0 && "max-h-2/5 shrink-0 border-b border-line",
				left.length > 0 && "focus:inset-ring focus:inset-ring-line-strong",
			)}
			data-only-here=""
		>
			<ul className="divide-y divide-line">
				{left.map((item) => (
					<li key={item.id} data-left={item.id}>
						<LeftItem item={item} onDiscard={() => setAsking(item)} />
					</li>
				))}
			</ul>
			{asking && (
				<DiscardQuestion
					kept={asking}
					onCancel={() => setAsking(undefined)}
					onConfirm={() => {
						setAsking(undefined);
						asking.discard();
						// The button that had the focus is gone. The list stays, also without anything in it.
						requestAnimationFrame(() => list.current?.focus({ preventScroll: true }));
					}}
				/>
			)}
		</section>
	);
}

export function LeftItem({ item, onDiscard }: { item: Kept; onDiscard: () => void }) {
	const { copied, failed, copy } = useCopyFeedback();
	const { label, text, problem, paste } = item;
	const whole = paste ? paste.text : text || undefined;
	return (
		<div className="flex flex-wrap items-start gap-x-4 gap-y-1 px-4 py-2">
			<div className="min-w-0 grow basis-80">
				<p className="text-meta break-words text-muted">{label}</p>
				{text && <FoldedText text={text} />}
				{(problem ?? failed) && <p className="text-ui text-red">{problem ?? "The text could not be copied."}</p>}
			</div>
			<span className="flex items-center gap-1">
				{whole !== undefined && (
					<Button variant="ghost" onClick={() => void copy(whole)} data-copy-left="">
						{copied ? "Copied" : "Copy text"}
					</Button>
				)}
				<Button variant="ghost" onClick={onDiscard} data-discard-left="">
					Discard…
				</Button>
			</span>
		</div>
	);
}

/** One edit or comment that the server refused, while the document is there. `text` can be copied; without it there is nothing to lose. */
export function RefusedNotice({
	id,
	text,
	folded,
	onDiscard,
	children,
}: {
	id: string;
	text: string | undefined;
	/** The text itself, below, where the sentence does not have it whole. */
	folded?: string | undefined;
	onDiscard: (() => void) | undefined;
	children: ReactNode;
}) {
	const { copied, failed, copy } = useCopyFeedback();
	return (
		<div role="alert" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-1 text-ui" data-refused-edit={id}>
			<span className="min-w-0 grow basis-80 break-words text-red">
				{children}
				{text !== undefined && " The text is only on this device."}
				{failed && " The text could not be copied."}
			</span>
			{folded !== undefined && (
				<div className="order-last w-full">
					<FoldedText text={folded} />
				</div>
			)}
			<span className="flex flex-wrap items-center gap-1">
				{text !== undefined && (
					<Button variant="ghost" onClick={() => void copy(text)} data-copy-edit="">
						{copied ? "Copied" : "Copy text"}
					</Button>
				)}
				{onDiscard && (
					<Button variant="ghost" onClick={onDiscard} data-discard-edit="">
						{text === undefined ? "Dismiss" : "Discard…"}
					</Button>
				)}
			</span>
		</div>
	);
}
export function RefusedCommentNotice({ comment, onDiscard }: { comment: RefusedComment; onDiscard: (() => void) | undefined }) {
	const { id, kind, code, message, text } = comment;
	const why = code === "not_found" && kind !== "new" ? "The comment was deleted" : sanitize(message).replace(/\.$/, "");
	const { label } = keptComment(comment);
	return (
		<RefusedNotice id={id} text={text} folded={sanitize(text)} onDiscard={onDiscard}>
			Your {label[0]!.toLowerCase() + label.slice(1)} was not saved: {why}.
		</RefusedNotice>
	);
}

/** The frame of what was refused while the document is there. The title leads here. */
export const REFUSED_FRAME =
	"max-h-2/5 shrink-0 overflow-y-auto border-b border-line bg-red-soft outline-none focus:inset-ring focus:inset-ring-line-strong";

/** Over the content of a document that has no list of its own. */
/** `fieldsOnly`: the words that their fields could not write, for a document that lists the rest. */
export function OnlyHere({ session, readOnly, onEmpty, fieldsOnly = false }: { session: DocumentSession; readOnly: boolean; onEmpty: () => void; fieldsOnly?: boolean }) {
	const left = useLeft(session);
	const isGone = useStorePart(session.connection, isDeleted);
	const composing = useComposing(isGone);
	const refused = useRefusedComments(session);
	const comments = fieldsOnly ? [] : refused;
	const allLost = useLostTexts(session);
	const lost = fieldsOnly ? [] : allLost;
	const outboxErrors = useOutboxErrors(session);
	const outboxFields = useReturnedFields(session);
	const holderRef = sessionHolderOf(session);
	const [asking, setAsking] = useState<{ kept: Kept; discard: () => void }>();
	const list = useRef<HTMLDivElement>(null);
	if (isGone) return composing || fieldsOnly ? null : <LeftList left={left} />;
	if (comments.length + lost.length + outboxErrors.length + outboxFields.length === 0) return null;
	return (
		<div ref={list} tabIndex={-1} className={REFUSED_FRAME} data-only-here="">
			{comments.map((comment) => (
				<RefusedCommentNotice key={comment.id} comment={comment} onDiscard={readOnly ? undefined : () => setAsking({ kept: keptComment(comment), discard: () => session.discardRefusedComment?.(comment.id) })} />
			))}
			{lost.map((text) => (
				<RefusedNotice
					key={text.id}
					id={text.id}
					text={text.text}
					folded={sanitize(text.text)}
					onDiscard={readOnly ? undefined : () => setAsking({ kept: keptLost(text), discard: () => session.discardLostText?.(text.id) })}
				>
					What you wrote it into was deleted elsewhere.
				</RefusedNotice>
			))}
			{outboxErrors.map((err) => (
				<RefusedNotice
					key={err.id}
					id={err.id}
					text={err.words}
					folded={sanitize(err.words || err.id)}
					onDiscard={readOnly ? undefined : () => setAsking({ kept: keptOutboxError(err), discard: () => session.holder?.get().dismissError(err.id) })}
				>
					Entry {sanitize(err.id)} could not be saved: {sanitize(err.reason)}.
				</RefusedNotice>
			))}
			{outboxFields.map((entry) => (
				<RefusedNotice
					key={entry.id}
					id={entry.id}
					text={entry.text}
					folded={sanitize(entry.text)}
					onDiscard={() => setAsking({ kept: keptField(entry), discard: () => void discardFieldEntry(holderRef, entry.id) })}
				>
					{sanitize(entry.label)} was not saved: {sanitize(entry.reason)}.
				</RefusedNotice>
			))}
			{asking && (
				<DiscardQuestion
					kept={asking.kept}
					onCancel={() => setAsking(undefined)}
					onConfirm={() => {
						setAsking(undefined);
						asking.discard();
						requestAnimationFrame(() => (list.current ? list.current.focus({ preventScroll: true }) : onEmpty()));
					}}
				/>
			)}
		</div>
	);
}

/** Instead of a document of which this device has nothing else. */
export function LeftAlone({ session, problem }: { session: DocumentSession; problem: ReactNode }) {
	const left = useLeft(session, true);
	const isGone = useStorePart(session.connection, isDeleted);
	return (
		<div data-document-canvas-area="">
			{isGone ? (
				<Callout tone="red" title="This document was deleted elsewhere">
					<LeftCount left={left} nothing="Nothing you wrote is left on this device." />
				</Callout>
			) : (
				problem
			)}
			{left.length > 0 && (
				<div className="mt-4 max-w-[640px]">
					<LeftList left={left} isWhole />
				</div>
			)}
		</div>
	);
}

const FOLDED_LINES = 4;
const FOLDED_CHARS = 280;
/** The start of a long text, or undefined for one that is shown whole. */
function startOf(text: string): string | undefined {
	const lines = text.trimEnd().split("\n");
	const start = lines.slice(0, FOLDED_LINES).join("\n");
	const cut = start.length > FOLDED_CHARS ? start.slice(0, FOLDED_CHARS).replace(/[\uD800-\uDBFF]$/, "") : start;
	return lines.length > FOLDED_LINES || cut !== start ? `${cut.trimEnd()}…` : undefined;
}
/** As it was typed; a page as its Markdown. */
export function FoldedText({ text }: { text: string }) {
	const [open, setOpen] = useState(false);
	const start = startOf(text);
	return (
		<>
			<p className="text-ui break-words whitespace-pre-wrap text-ink" data-kept-text="">
				{start === undefined || open ? text : start}
			</p>
			{start !== undefined && (
				<Button variant="ghost" size="sm" className="-ml-2" aria-expanded={open} onClick={() => setOpen(!open)} data-show-all="">
					{open ? "Show less" : "Show all"}
				</Button>
			)}
		</>
	);
}

/** Names the place and the first words: with several texts in a list one cannot see behind the question which one it is about. */
export function DiscardQuestion({ kept, onCancel, onConfirm }: { kept: Kept; onCancel: () => void; onConfirm: () => void }) {
	const { paste } = kept;
	if (paste) {
		return (
			<ConfirmDialog title="Discard this paste?" confirmLabel="Discard the paste" onCancel={onCancel} onConfirm={onConfirm}>
				<span className="break-words">
					{paste.what}: {paste.text === undefined ? "only this entry is left, without the text." : "the text is stored only on this device. After this it is gone."}
				</span>
			</ConfirmDialog>
		);
	}
	const words = shorten(kept.text.replace(/\s+/g, " ").trim());
	return (
		<ConfirmDialog
			title={words ? "Discard this text?" : "Discard this edit?"}
			confirmLabel={words ? "Discard the text" : "Discard the edit"}
			onCancel={onCancel}
			onConfirm={onConfirm}
		>
			<span className="break-words">
				{words ? `“${words}” ${kept.place} is` : kept.place ? `What you wrote ${kept.place} is` : "It is"} stored only on this device. After
				this it is gone.
			</span>
		</ConfirmDialog>
	);
}
