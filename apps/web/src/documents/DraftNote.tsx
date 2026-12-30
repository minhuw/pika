/** What shows a text that was not posted: the field that goes on with it, a line in the card of its thread, and a card of its own. */
import type { AgentRef, DocumentSession, Thread } from "@pika/documents";
import { MessageSquareMore } from "lucide-react";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "../components/ui";
import { Button } from "../components/ui/button";
import { Pressable } from "../components/ui/pressable";
import { useCopyFeedback } from "../lib/clipboard";
import { sanitize } from "../nodes/contract";
import { type Draft, type DraftBook, type DraftTarget, draftName } from "./drafts";
import { errorText, useStorePart } from "./hooks";
import { CommentField, cardClass, useFocusLost } from "./parts";
import type { PlacedDraft } from "./useDraftCards";

type Notify = (message: string, tone: "info" | "error") => void;

/** The sign of a card with a text that was not posted: a bubble that is being written. */
export const DraftGlyph = MessageSquareMore;

/** Hands the text to the session as the comment it was written for, atomically replacing any prior draft in one write. Throws when the session does not take it. */
export function postDraft(session: DocumentSession, draft: Draft, write?: { id: string; replaces?: string }): void {
	const { kind, threadId, messageId, anchor, text } = draft;
	if (kind === "reply") session.reply(threadId, text, messageId, write);
	else if (kind === "edit") session.editMessage(threadId, messageId, text, write);
	else session.createThread(anchor, text, { threadId, messageId, ...write });
}

/** Posts a question about a proposal, and sends it to its author at once. Throws like `postDraft`, before anything is sent. */
export function postQuestion(session: DocumentSession, draft: Draft, notify: Notify, write?: { id: string; replaces?: string }): void {
	const { agent, proposalId, threadId } = draft;
	if (!agent || !proposalId) throw new Error(`draft ${draft.id} is no question`);
	postDraft(session, draft, write);
	void sendQuestion(session, threadId, agent, proposalId, notify);
}
async function sendQuestion(
	session: DocumentSession,
	threadId: string,
	agent: AgentRef,
	proposalId: string,
	notify: Notify,
): Promise<void> {
	try {
		const batch = await session.sendThreads({
			threadIds: [threadId],
			to: agent,
			note: `Read proposal ${proposalId} with document_read before answering. Use the same proposal id in document_edit to update it.`,
		});
		if (batch.delivery === "stored") notify("Comment saved. Retry sending it from Comments.", "error");
		else notify(`Sent to ${sanitize(agent.name) || "Agent"}.`, "info");
	} catch (error) {
		notify(errorText(error), "error");
	}
}

/** A `CommentField` whose text is kept on this device until it is posted or emptied. */
export function DraftCommentField({
	drafts,
	target,
	known,
	onPost,
	autoFocus = false,
	...field
}: Omit<ComponentProps<typeof CommentField>, "initial" | "onDraft" | "onSubmit" | "note"> & {
	drafts: DraftBook;
	target: DraftTarget;
	/** The draft to go on with; read once. Default: the last one for the target. */
	known?: Draft | undefined;
	/** Closes the field, or leaves it to be emptied. When it throws, or answers false, the text and its draft stay. */
	onPost: (draft: Draft, write: { id: string; replaces?: string }) => void | false;
}) {
	const [writer] = useState(() => drafts.field(target, known));
	useEffect(() => () => writer.dispose(), [writer]);
	/** Another window went on with the text (or claimed it on reload): a new field begins with it. */
	const [turn, setTurn] = useState(0);
	const box = useRef<HTMLDivElement>(null);
	const shown = useRef(writer.text);
	useEffect(
		() =>
			drafts.all.subscribe(() => {
				// Never under the hands of the owner. What is written on here becomes a draft of its own.
				if (document.hasFocus() && box.current?.contains(document.activeElement)) return;
				const text = writer.adopt();
				if (text === shown.current) return;
				shown.current = text;
				setTurn((n) => n + 1);
			}),
		[drafts, writer],
	);
	const written = useStorePart(drafts.all, () => writer.draft() !== undefined);
	const unkept = useStorePart(drafts.all, () => writer.unkept());
	return (
		<div ref={box}>
			<CommentField
				key={turn}
				{...field}
				autoFocus={autoFocus && turn === 0}
				initial={shown.current}
				note={written && <span data-not-posted="">Not posted</span>}
				onDraft={(text) => {
					shown.current = text;
					writer.write(text);
				}}
				onSubmit={(text) => {
					const posted = writer.commit(text, (draft, write) => onPost(draft, write));
					if (posted === undefined) return false;
					shown.current = target.prefilled ?? "";
				}}
			/>
			{unkept && (
				<p role="alert" className="mt-1.5 text-meta text-red" data-draft-unkept="">
					This text could not be kept on this device. Post it or copy it before you close the page.
				</p>
			)}
		</div>
	);
}

const SMALL = "h-6 px-1.5 text-meta";

/** Asks in its own place: a dialog would close the card under it. */
export function Discard({ onDiscard, children }: { onDiscard: () => void; children?: ReactNode }) {
	const [asked, setAsked] = useState(false);
	return asked ? (
		<>
			<span className="text-meta text-muted">Discard this text?</span>
			<Button type="button" variant="ghost" size="sm" className={cn(SMALL, "text-red")} onClick={onDiscard} data-discard-draft="">
				Discard
			</Button>
			<Button type="button" variant="ghost" size="sm" autoFocus className={SMALL} onClick={() => setAsked(false)}>
				Keep
			</Button>
		</>
	) : (
		<>
			{children}
			<Button type="button" variant="ghost" size="sm" className={SMALL} onClick={() => setAsked(true)} data-ask-discard="">
				Discard…
			</Button>
		</>
	);
}

/** In the card of a thread, where its field is closed. */
export function NotPosted({ text, onContinue, onDiscard }: { text: string; onContinue: () => void; onDiscard: () => void }) {
	return (
		<div className="mt-1" data-not-posted="">
			<p className="truncate text-meta text-subtle">
				Not posted: <span className="text-muted">{sanitize(text)}</span>
			</p>
			<div className="-ml-1.5 flex flex-wrap items-center">
				<Discard onDiscard={onDiscard}>
					<Button type="button" variant="ghost" size="sm" className={SMALL} onClick={onContinue} data-continue-draft="">
						Continue
					</Button>
				</Discard>
			</div>
		</div>
	);
}

/** A text without a field in the document: a new comment, a question, or one whose comment or place is gone. */
export function DraftNote({
	entry: {
		item: { draft, blocked, canReopen },
		place,
	},
	drafts,
	session,
	active,
	withPlace,
	onReveal,
	onActivate,
	onPosted,
	onFocusLost,
	notify,
}: {
	entry: PlacedDraft;
	drafts: DraftBook;
	session: DocumentSession;
	active: boolean;
	withPlace: boolean;
	onReveal: () => void;
	onActivate: () => void;
	onPosted: (threadId: Thread["id"]) => void;
	onFocusLost: () => void;
	notify: Notify;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useFocusLost(ref, onFocusLost);
	const text = useStorePart(drafts.all, (all) => all.find(({ id }) => id === draft.id)?.text ?? draft.text);
	const { copied, failed, copy } = useCopyFeedback();
	const detached = place?.state === "detached";
	const label = sanitize(place?.state === "attached" ? place.label : draft.anchor.label);
	const quote = sanitize(draft.anchor.quote);
	/** A question is about its proposal, wherever the words are now. */
	const why = blocked ?? (detached && draft.kind === "new" ? "This place is no longer in the document." : undefined);
	const name = draftName(draft);
	return (
		<div
			ref={ref}
			data-document-draft={draft.kind}
			data-active={active ? "true" : undefined}
			data-detached={detached ? "true" : undefined}
			className={cardClass({ open: false, active })}
			onClick={(event) => {
				if (!(event.target as Element).closest("button, textarea") && window.getSelection()?.isCollapsed) onActivate();
			}}
		>
			<div data-note-heading="" className="mb-2 flex min-h-6 min-w-0 items-center border-b border-line pb-1">
				<Pressable
					type="button"
					onClick={onReveal}
					disabled={detached}
					aria-label={detached ? undefined : `Show in document: ${quote || label}`}
					title={quote || label}
					className="min-w-0 flex-1 shrink flex-col items-stretch gap-0 rounded-xs text-left text-meta text-subtle not-disabled:hover:text-ink"
				>
					{withPlace && label && label !== quote && <span className="block truncate text-muted">{label}</span>}
					<span className={cn("block truncate", detached && "line-through")}>{quote || label || name}</span>
				</Pressable>
			</div>
			<p className="mb-1 text-meta font-medium text-ink">{name}</p>
			{why === undefined ? (
				<>
					<DraftCommentField
						drafts={drafts}
						target={targetOf(draft)}
						known={draft}
						label={name}
						placeholder={draft.kind === "ask" ? "Ask about this proposal…" : "Add a comment…"}
						submitLabel={draft.kind === "ask" ? "Send comment" : "Comment"}
						onPost={(now, write) => {
							if (now.kind === "ask") postQuestion(session, now, notify, write);
							else postDraft(session, now, write);
							onPosted(now.threadId);
						}}
					/>
					<div className="mt-1 flex flex-wrap items-center justify-end">
						<Discard onDiscard={() => drafts.remove(draft.id)} />
					</div>
				</>
			) : (
				<>
					<p className="max-h-[200px] overflow-y-auto text-talk break-words whitespace-pre-wrap text-ink" data-draft-text="">
						{sanitize(text)}
					</p>
					<p className="mt-1 text-meta text-subtle" data-not-posted="">
						Not posted.{why && ` ${why}`}
						{failed && <span role="alert"> The text could not be copied.</span>}
					</p>
					<div className="-ml-1.5 flex flex-wrap items-center">
						<Discard onDiscard={() => drafts.remove(draft.id)}>
							{canReopen && (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className={SMALL}
									onClick={() => {
										session.reopen(draft.threadId);
										onPosted(draft.threadId);
									}}
									data-reopen-draft=""
								>
									Reopen
								</Button>
							)}
							<Button type="button" variant="ghost" size="sm" className={SMALL} onClick={() => void copy(text)} data-copy-draft="">
								{copied ? "Copied" : "Copy text"}
							</Button>
						</Discard>
					</div>
				</>
			)}
		</div>
	);
}

/** Only those that a card can go on with. */
function targetOf({ kind, anchor, proposalId, agent, threadId, messageId }: Draft): DraftTarget {
	if (kind === "ask" && proposalId && agent) return { kind, anchor, proposalId, agent };
	if (kind === "reply") return { kind, anchor, threadId };
	return kind === "edit" ? { kind, anchor, threadId, messageId } : { kind: "new", anchor };
}
