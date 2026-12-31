/** One thread as a note, and the comments not sent yet as one batch for an agent. The same beside the text, in a popover, and in the panel. */
import type { AgentRef, AnchorResolution, CommentBatch, DocumentSession, Store, Thread, ThreadMessage } from "@pika/documents";
import { rangeIdsOfAnchor, rangeOfAnchor } from "@pika/documents/table";
import { Check, ChevronDown, Clock, MessageSquareDashed, Plus, RotateCcw, Settings } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import { cn, IconButton, Pressable } from "../components/ui";
import { Button } from "../components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuHint,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { Popover, PopoverContent } from "../components/ui/popover";
import { usePhoneViewport } from "../lib/phone";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { StatusGlyph } from "../nodes/workspace/status";
import { DocumentAccessHint, NodeUpdateHint } from "./DocumentAccessHint";
import { DraftCommentField, NotPosted, postDraft } from "./DraftNote";
import type { DraftBook } from "./drafts";
import { errorText, useStore, useStorePart } from "./hooks";
import type { DocumentAgents, DocumentAgentTarget, NodeUpdateRequired } from "./host";
import { AuthorMark, cardClass, Time, useAuthorName, useFocusLost } from "./parts";

const isUnsent = (message: ThreadMessage): boolean => message.author.kind === "owner" && message.batchId === undefined;
export const hasUnsent = (thread: Thread): boolean => thread.status === "open" && thread.messages.some(isUnsent);
/** An agent wrote last, so the next step is the owner's. */
export const waitsForOwner = (thread: Thread): boolean => thread.status === "open" && thread.messages.at(-1)?.author.kind === "agent";

export const sameAgent = (a: AgentRef, b: AgentRef): boolean =>
	a.conversationId || b.conversationId
		? a.conversationId === b.conversationId
		: a.agentId && b.agentId
			? a.agentId === b.agentId && a.nodeId === b.nodeId
			: a.sessionId === b.sessionId;

/** The last batch each thread was part of. */
export function useLastBatches(store: Store<readonly CommentBatch[]>): ReadonlyMap<string, CommentBatch> {
	const batches = useStore(store);
	return useMemo(() => {
		const out = new Map<string, CommentBatch>();
		for (const batch of [...batches].sort((a, b) => a.createdAt - b.createdAt)) for (const id of batch.threadIds) out.set(id, batch);
		return out;
	}, [batches]);
}

export interface ThreadNoteProps {
	thread: Thread;
	/** Texts for this thread that were not posted. */
	drafts: DraftBook;
	/** Undefined while it is not known: only an answer can say that a place is gone. */
	place: AnchorResolution | undefined;
	batch: CommentBatch | undefined;
	agents: DocumentAgents;
	active: boolean;
	readOnly: boolean;
	session: DocumentSession;
	/** In a list away from the text: the name of the place stands over the words. */
	withPlace?: boolean;
	/** On a surface of its own, as in a popover. */
	plain?: boolean;
	onReveal: () => void;
	/** A click on the note outside its controls. */
	onActivate?: () => void;
	/** The focus was on a control that went away with the note. */
	onFocusLost?: () => void;
	notify: (message: string, tone: "info" | "error") => void;
}

const nothing = () => {};

/** Words between single backticks on one line. The groups of `split` make every second part one of them. */
const CODE_SPAN = /(?<!`)`([^`\n]+)`(?!`)/;

/** A comment as it was written, with the names in backticks as code. It is no Markdown: everything else stays as it is. */
function CommentText({ text }: { text: string }): ReactNode {
	return text.split(CODE_SPAN).map((part, index) => {
		if (index % 2 === 0) return <Fragment key={index}>{part}</Fragment>;
		return part.trim() ? (
			<code key={index} className="rounded-xs bg-soft box-decoration-clone px-1 py-px font-mono text-meta">
				{part}
			</code>
		) : (
			<Fragment key={index}>{`\`${part}\``}</Fragment>
		);
	});
}
const WORD_BUTTON = "h-6 rounded-xs px-1 text-meta max-sm:h-11 max-sm:px-2";
const ON_HOVER =
	"opacity-0 group-focus-within/note:opacity-100 group-hover/note:opacity-100 max-sm:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100";

export function ThreadNote({
	thread,
	drafts,
	place,
	batch,
	active,
	readOnly,
	session,
	agents,
	withPlace = false,
	plain = false,
	onReveal,
	onActivate,
	onFocusLost = nothing,
	notify,
}: ThreadNoteProps) {
	const nameOf = useAuthorName();
	const phone = usePhoneViewport();
	const ref = useRef<HTMLDivElement>(null);
	const [editing, setEditing] = useState<string | null>(null);
	useFocusLost(ref, onFocusLost);
	const detached = place?.state === "detached";
	/** Of a range others can be left when the first is gone; whoever shows it finds out. */
	const canReveal = !detached || rangeIdsOfAnchor(thread.anchor) !== undefined;
	const label = sanitize(place?.state === "attached" ? place.label : thread.anchor.label);
	const quote = thread.anchor.kind === "slide" ? "" : sanitize(thread.anchor.quote);
	/** What the owner chose, of which the place is only the first. */
	const range = sanitize(rangeOfAnchor(thread.anchor) ?? "");
	const firstNow = !range ? "" : detached ? "The first of it is gone." : withPlace && place ? `Now first: ${label}` : "";
	/** The words stand under the message they are about: an agent can have answered an earlier one since. */
	const lastUnsent = hasUnsent(thread) ? thread.messages.findLast(isUnsent) : undefined;
	const neverSent = thread.messages.every(isUnsent);
	const answered = waitsForOwner(thread);
	const writes = !readOnly && thread.status === "open";
	const replyTarget = { kind: "reply", threadId: thread.id, anchor: thread.anchor } as const;
	const reply = useStorePart(drafts.all, () => drafts.find(replyTarget)?.text);
	/** "Continue" was pressed: the field takes the focus, once. */
	const [toReply, setToReply] = useState(false);
	useEffect(() => {
		if (!active) setToReply(false);
	}, [active]);

	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: the button with the author does the same with the keyboard.
		<div
			ref={ref}
			data-document-thread={thread.id}
			data-active={active ? "true" : undefined}
			data-detached={detached ? "true" : undefined}
			className={cn("group/note", plain ? "px-2 py-1" : cardClass({ open: thread.status === "open", active }))}
			onClick={(event) => {
				if ((event.target as Element).closest("button, textarea, a") || !window.getSelection()?.isCollapsed) return;
				onActivate?.();
			}}
		>
			<div data-note-heading="" className="mb-2 flex min-h-6 min-w-0 items-center gap-1 border-b border-line pb-1">
				<Pressable
					type="button"
					onClick={onReveal}
					disabled={!canReveal}
					aria-label={!canReveal ? undefined : `Show in document: ${range ? `${range}: ` : ""}${quote || label}`}
					title={range ? [range, quote, firstNow].filter(Boolean).join("\n") : quote || label}
					className="min-w-0 flex-1 rounded-xs text-left text-meta text-subtle not-disabled:hover:text-ink"
					data-reveal-thread=""
				>
					{range && (
						<span className="block break-words text-muted" data-thread-range="">
							{range}
						</span>
					)}
					{detached && !range && (
						<span className="block text-meta text-subtle" data-thread-removed="">
							Text removed
						</span>
					)}
					{!range && withPlace && label && quote && label !== quote && <span className="block truncate text-muted">{label}</span>}
					<span className={cn("block truncate", detached && !range && "line-through")} data-thread-quote="">
						{quote || label || "Comment"}
					</span>
					{firstNow && (
						<span className="block truncate" data-thread-first="">
							{firstNow}
						</span>
					)}
				</Pressable>
				{!readOnly && (
					<IconButton
						type="button"
						label={thread.status === "open" ? "Resolve" : "Reopen"}
						{...tip(thread.status === "open" ? "Resolve" : "Reopen")}
						onClick={() => (thread.status === "open" ? session.resolve(thread.id) : session.reopen(thread.id))}
						size="icon-xs"
						variant="ghost"
						className="-mr-1 max-sm:size-11"
						{...(thread.status === "open" ? { "data-resolve-thread": "" } : { "data-reopen-thread": "" })}
					>
						{thread.status === "open" ? <Check {...uiIcon(14)} /> : <RotateCcw {...uiIcon(14)} />}
					</IconButton>
				)}
			</div>
			<ol className="flex flex-col gap-2">
				{thread.messages.map((message) => {
					const showEdit = isUnsent(message) && !readOnly && editing !== message.id;
					const showDelete = message === lastUnsent && neverSent && !readOnly;
					const messageAuthor = nameOf(message.author);
					return (
						<li key={message.id} data-thread-message={message.id}>
							<div className="flex h-5 items-center gap-2">
								<AuthorMark author={message.author} />
								<span className="min-w-0 truncate text-meta font-medium text-ink" data-author-name="" {...tip(messageAuthor)}>
									{messageAuthor}
								</span>
								<span className="ml-auto flex shrink-0 items-center gap-1">
									{!phone && showEdit && (
										<Button
											type="button"
											size="xs"
											variant="ghost"
											onClick={() => setEditing(message.id)}
											className={cn(WORD_BUTTON, ON_HOVER)}
											data-edit-message=""
										>
											Edit
										</Button>
									)}
									<Time at={message.createdAt} />
								</span>
							</div>
							<div className="mt-0.5 pl-7">
								{editing === message.id && !readOnly ? (
									<DraftCommentField
										drafts={drafts}
										target={editOf(thread, message)}
										label="Edit comment"
										placeholder="Comment"
										submitLabel="Save"
										autoFocus
										onPost={(draft, write) => {
											postDraft(session, draft, write);
											setEditing(null);
										}}
										onCancel={() => setEditing(null)}
									/>
								) : (
									<p className="text-talk break-words whitespace-pre-wrap text-ink">
										<CommentText text={sanitize(message.text)} />
									</p>
								)}
								{writes && isUnsent(message) && editing !== message.id && (
									<EditNotPosted drafts={drafts} thread={thread} message={message} onContinue={() => setEditing(message.id)} />
								)}
								{phone
									? (message === lastUnsent || showEdit) && (
											<div
												className="flex h-11 items-center gap-1 text-meta text-subtle"
												data-not-sent={message === lastUnsent ? "" : undefined}
												data-comment-actions=""
											>
												{message === lastUnsent && <span>Not sent</span>}
												{(showEdit || showDelete) && (
													<span className="ml-auto flex shrink-0 items-center gap-1">
														{showEdit && (
															<Button
																type="button"
																size="xs"
																variant="ghost"
																onClick={() => setEditing(message.id)}
																className={cn(WORD_BUTTON, ON_HOVER)}
																data-edit-message=""
															>
																Edit
															</Button>
														)}
														{showDelete && (
															<Button
																type="button"
																size="xs"
																variant="ghost"
																aria-label="Delete comment"
																onClick={() => session.deleteThread(thread.id)}
																className={cn(WORD_BUTTON, ON_HOVER)}
																data-delete-thread=""
															>
																Delete
															</Button>
														)}
													</span>
												)}
											</div>
										)
									: message === lastUnsent && (
											<div className="flex h-6 items-center text-meta text-subtle" data-not-sent="">
												Not sent
												{neverSent && !readOnly && (
													<Button
														type="button"
														size="xs"
														variant="ghost"
														aria-label="Delete comment"
														onClick={() => session.deleteThread(thread.id)}
														className={cn(WORD_BUTTON, ON_HOVER, "ml-auto")}
														data-delete-thread=""
													>
														Delete
													</Button>
												)}
											</div>
										)}
							</div>
						</li>
					);
				})}
			</ol>
			<div className="pl-7">
				{thread.status === "resolved" ? (
					<p className="text-meta text-subtle" data-comment-resolved="">
						Resolved
					</p>
				) : (
					batch && !answered && <BatchState batch={batch} session={session} agents={agents} readOnly={readOnly} notify={notify} />
				)}
			</div>
			{/* Also at rest where an agent wrote last: the next step is the owner's. */}
			{(active || answered) && writes && (
				<div className="mt-2">
					<DraftCommentField
						drafts={drafts}
						target={replyTarget}
						autoFocus={toReply}
						label="Reply"
						placeholder="Reply…"
						submitLabel="Reply"
						onPost={(draft, write) => postDraft(session, draft, write)}
					/>
				</div>
			)}
			{!(active || answered) && writes && reply !== undefined && (
				<NotPosted
					text={reply}
					onContinue={() => {
						setToReply(true);
						onActivate?.();
					}}
					onDiscard={() => drafts.remove(drafts.find(replyTarget)!.id)}
				/>
			)}
		</div>
	);
}

const editOf = (thread: Thread, message: ThreadMessage) =>
	({ kind: "edit", threadId: thread.id, messageId: message.id, anchor: thread.anchor, prefilled: message.text }) as const;

function EditNotPosted({
	drafts,
	thread,
	message,
	onContinue,
}: {
	drafts: DraftBook;
	thread: Thread;
	message: ThreadMessage;
	onContinue: () => void;
}) {
	const target = editOf(thread, message);
	const text = useStorePart(drafts.all, () => drafts.find(target)?.text);
	return text === undefined ? null : (
		<NotPosted text={text} onContinue={onContinue} onDiscard={() => drafts.remove(drafts.find(target)!.id)} />
	);
}

function BatchState({
	batch,
	session,
	agents,
	readOnly,
	notify,
}: {
	batch: CommentBatch;
	agents: DocumentAgents;
	session: DocumentSession;
	readOnly: boolean;
	notify: (message: string, tone: "info" | "error") => void;
}) {
	const nameOf = useAuthorName();
	const [busy, setBusy] = useState(false);
	const name = nameOf({ kind: "agent", agent: batch.to });
	const waiting = !!batch.readAt || batch.delivery === "announced";
	const again = async () => {
		setBusy(true);
		try {
			const next = await session.announce(batch.id);
			if (next.delivery === "stored") notify(`${name} could not be reached. The comments stay stored with the document.`, "error");
		} catch (error) {
			notify(`The comments were not sent: ${errorText(error)}`, "error");
		} finally {
			setBusy(false);
		}
	};
	const undelivered = batch.delivery === "stored" && !batch.readAt && !readOnly;
	const updateRequired = undelivered ? agents.updateRequired?.(batch.to) : undefined;
	const missingAccess = undelivered && !updateRequired ? agents.missingAccess(batch.to) : undefined;
	return (
		<>
			<p
				className="flex min-h-6 flex-wrap items-center gap-x-1 text-meta text-subtle"
				data-batch-state={batch.readAt ? "read" : batch.delivery}
			>
				{waiting ? (
					<span className="inline-flex min-w-0 max-w-full items-center gap-1 whitespace-nowrap" {...tip(name)}>
						<Clock {...uiIcon(14)} className="shrink-0" />
						<span className="truncate">
							{batch.readAt ? "Read by " : "Sent to "}
							{name}
						</span>
						<span className="shrink-0"> · waiting</span>
					</span>
				) : (
					<span className="min-w-0 text-yellow [overflow-wrap:anywhere]">Not delivered to {name}</span>
				)}
				{undelivered && !updateRequired && !missingAccess && (
					<Button
						type="button"
						size="xs"
						variant="ghost"
						disabled={busy}
						onClick={() => void again()}
						className={cn(WORD_BUTTON, "shrink-0 text-ink")}
						data-announce-batch=""
					>
						{busy ? "Sending…" : "Send again"}
					</Button>
				)}
			</p>
			{updateRequired && <NodeUpdateHint update={updateRequired} />}
			{missingAccess && <DocumentAccessHint target={{ missingAccess }} notify={notify} />}
		</>
	);
}

/** Without it, a conversation missing from the list of receivers would look deleted. */
function ConversationsFailed({ error, retry }: { error: string; retry: () => Promise<void> }) {
	const [busy, setBusy] = useState(false);
	const again = async () => {
		setBusy(true);
		try {
			await retry();
		} finally {
			setBusy(false);
		}
	};
	return (
		<p role="status" title={error} className="flex items-start gap-1 text-meta text-muted" data-conversations-failed="">
			<span className="min-w-0 flex-1">The Cloud Conversations could not be loaded.</span>
			<Button
				type="button"
				size="xs"
				variant="ghost"
				disabled={busy}
				onClick={() => void again()}
				className={cn(WORD_BUTTON, "shrink-0 text-ink")}
				data-retry-conversations=""
			>
				{busy ? "Loading…" : "Try again"}
			</Button>
		</p>
	);
}

/** The sign of a comment that no agent has: a bubble whose outline is not closed yet. */
export const UnsentGlyph = MessageSquareDashed;

export interface BatchBarProps {
	session: DocumentSession;
	threads: readonly Thread[];
	agents: DocumentAgents;
	lastAgent: AgentRef | undefined;
	notify: (message: string, tone: "info" | "error") => void;
	/** The bar of the document says the number already: the button says how many it sends. */
	counted?: boolean;
}

/** The batch in the bar of the document, for a view that shows no comment whole: it says the number, and opens what sends them. `brief`: a sign in place of the words. */
export function UnsentComments({
	onFocusLost,
	brief = false,
	list,
	...batch
}: BatchBarProps & {
	onFocusLost: () => void;
	brief?: boolean;
	/** The list of all comments, where there is one: it says which they are, and sends them. */
	list?: { open: boolean; toggle: () => void } | undefined;
}) {
	const [open, setOpen] = useState(false);
	const button = useRef<HTMLButtonElement>(null);
	return (
		<>
			<Button
				ref={button}
				type="button"
				size="sm"
				variant="ghost"
				aria-haspopup="dialog"
				aria-expanded={list ? list.open : open}
				onClick={() => (list ? list.toggle() : setOpen(!open))}
				aria-label={`${batch.threads.length} not sent`}
				{...tip("No agent has these comments yet")}
				className="shrink-0 rounded-sm border border-dashed border-line-strong font-medium whitespace-nowrap tnum"
				data-unsent-comments=""
			>
				{brief && <UnsentGlyph {...uiIcon(14)} />}
				{brief ? batch.threads.length : `${batch.threads.length} not sent`}
			</Button>
			{!list && (
				<Popover
					open={open}
					onOpenChange={(next, { event }) => {
						// The button itself closes it.
						if (!next && event.target instanceof Node && button.current?.contains(event.target)) return;
						setOpen(next);
					}}
				>
					<PopoverContent
						anchor={button}
						align="end"
						className="w-auto max-w-[288px] p-2"
						aria-label="Comments not sent"
						finalFocus={button}
						data-unsent-popover=""
					>
						<BatchOnItsOwn {...batch} onFocusLost={onFocusLost} />
					</PopoverContent>
				</Popover>
			)}
		</>
	);
}

/** Sending takes the button and the popover away together, with the focus in it. */
function BatchOnItsOwn({ onFocusLost, ...batch }: BatchBarProps & { onFocusLost: () => void }) {
	const ref = useRef<HTMLDivElement>(null);
	useFocusLost(ref, onFocusLost);
	return (
		<div ref={ref}>
			<BatchBar {...batch} counted />
		</div>
	);
}

/** Agents that were started for comments that did not reach them yet, by machine. The bar can be mounted anew before the next attempt. */
const startedFor = new WeakMap<DocumentSession, Map<string, AgentRef>>();

export function BatchBar({ session, threads, agents, lastAgent, notify, counted = false }: BatchBarProps) {
	const [chosen, setChosen] = useState<string>();
	const [sending, setSending] = useState(false);
	// The last agent may have no session on a connected node now; the comments wait for it with the document.
	const awayUpdate = lastAgent && agents.updateRequired?.(lastAgent);
	const awayAccess = lastAgent && !awayUpdate ? agents.missingAccess(lastAgent) : undefined;
	const away = lastAgent && !agents.targets.some((target) => sameAgent(target.ref, lastAgent)) ? lastAgent : undefined;
	const options: DocumentAgentTarget[] = [
		...(away
			? [
					{
						id: `away:${away.sessionId}`,
						label: sanitize(away.name),
						detail: "Not connected",
						ref: away,
						...(awayUpdate
							? {
									disabledReason: `Update pika-node on ${sanitize(awayUpdate.nodeName)} to use documents`,
									updateRequired: awayUpdate,
								}
							: awayAccess
								? { missingAccess: awayAccess }
								: {}),
					},
				]
			: []),
		...agents.targets,
	];
	const updateNodes: NodeUpdateRequired[] = [];
	const seenUpdateNodes = new Set<string>();
	for (const option of options) {
		const update = option.updateRequired;
		if (!update || seenUpdateNodes.has(update.nodeId)) continue;
		seenUpdateNodes.add(update.nodeId);
		updateNodes.push(update);
	}
	const allowed = options.filter((option) => option.disabledReason === undefined);
	const newOptions = (agents.newAgentMachines ?? []).map((machine) => ({
		id: `new:${machine.nodeId}`,
		label: `new agent on ${sanitize(machine.name)}`,
		menuLabel: `New agent on ${sanitize(machine.name)}`,
		machine,
	}));
	const chosenNew = newOptions.find((option) => option.id === chosen);
	const existingTarget = chosenNew
		? undefined
		: (allowed.find((option) => option.id === chosen) ??
			(lastAgent && allowed.find((option) => sameAgent(option.ref, lastAgent))) ??
			allowed.find((option) => option.id === agents.activeId));
	const newTarget = chosenNew ?? (!existingTarget && allowed.length === 0 ? newOptions[0] : undefined);

	const send = async () => {
		if (newTarget) {
			setSending(true);
			try {
				const { nodeId, start } = newTarget.machine;
				const started = startedFor.get(session) ?? new Map<string, AgentRef>();
				startedFor.set(session, started);
				const ref = started.get(nodeId) ?? (await start());
				started.set(nodeId, ref);
				const batch = await session.sendThreads({ threadIds: threads.map((thread) => thread.id), to: ref });
				started.delete(nodeId);
				if (batch.delivery === "stored")
					notify(`${sanitize(ref.name)} could not be reached. The comments are stored with the document.`, "error");
			} catch (error) {
				notify(`The comments were not sent: ${errorText(error)}`, "error");
			} finally {
				setSending(false);
			}
			return;
		}
		if (!existingTarget || existingTarget.disabledReason !== undefined || existingTarget.missingAccess) return;
		setSending(true);
		try {
			const batch = await session.sendThreads({ threadIds: threads.map((thread) => thread.id), to: existingTarget.ref });
			if (batch.delivery === "stored")
				notify(`${existingTarget.label} could not be reached. The comments are stored with the document.`, "error");
			else if (agents.targets.some((option) => option.id === existingTarget.id)) agents.select(existingTarget.id);
		} catch (error) {
			notify(`The comments were not sent: ${errorText(error)}`, "error");
		} finally {
			setSending(false);
		}
	};

	const hasMenu = options.length > 0 || newOptions.length > 1;
	const name = newTarget ? newTarget.label : existingTarget ? sanitize(existingTarget.label) : undefined;
	const what = counted && threads.length > 1 ? `Send ${threads.length}` : "Send";
	const canSend = newTarget !== undefined || (existingTarget !== undefined && existingTarget.missingAccess === undefined);
	return (
		<div className="flex flex-col gap-1" data-comment-batch="">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<span className={cn("shrink-0 text-meta text-subtle tnum", counted && "sr-only")} role="status">
					{threads.length} not sent
				</span>
				<span className="ml-auto flex min-w-0 max-w-full items-stretch">
					<Button
						type="button"
						variant="outline"
						disabled={!canSend || sending}
						onClick={() => void send()}
						className={cn("h-auto min-h-7 min-w-0 shrink py-1 text-ui whitespace-normal", hasMenu && "rounded-r-none border-r-0")}
						data-send-comments=""
					>
						<span className="min-w-0 [overflow-wrap:anywhere]">{sending ? "Sending…" : name ? `${what} to ${name}` : what}</span>
					</Button>
					{hasMenu && (
						<DropdownMenu>
							<DropdownMenuTrigger
								type="button"
								aria-label={name ? `Send to ${name}. Choose another agent` : "Choose an agent"}
								className="inline-flex min-h-7 shrink-0 items-center gap-1 rounded-r-sm border border-line-strong bg-raised px-1.5 text-ui text-muted hover:bg-hover hover:text-ink"
								data-comment-receiver=""
							>
								<span className={cn(name && "sr-only")}>{name ?? "Choose an agent"}</span>
								<ChevronDown {...uiIcon(14)} />
							</DropdownMenuTrigger>
							<DropdownMenuContent side="bottom" align="end" className="max-w-[320px] min-w-[232px]" aria-label="Agents">
								{options.map((option) => {
									const stacked = option.disabledReason !== undefined || option.missingAccess !== undefined;
									return (
										<DropdownMenuItem
											key={option.id}
											disabled={option.disabledReason !== undefined}
											onClick={() => {
												if (option.disabledReason === undefined) setChosen(option.id);
											}}
											className={cn(stacked && "h-auto items-start py-1")}
											data-comment-receiver-option={option.id}
										>
											<DropdownMenuIcon className={cn(stacked && "mt-0.5")}>
												{option.id === existingTarget?.id ? (
													<Check {...uiIcon()} />
												) : option.mark ? (
													<StatusGlyph mark={option.mark} size={14} />
												) : null}
											</DropdownMenuIcon>
											{option.disabledReason !== undefined ? (
												<span className="min-w-0">
													<span className="block truncate">{option.label}</span>
													<span className="block text-meta whitespace-normal text-muted">{option.disabledReason}</span>
												</span>
											) : option.missingAccess !== undefined ? (
												<span className="min-w-0 flex-1">
													<span className="flex items-center gap-2">
														<span className="min-w-0 truncate">{option.label}</span>
														{option.detail === "Not connected" && <DropdownMenuHint className="ml-auto">{option.detail}</DropdownMenuHint>}
													</span>
													<span className="block text-meta whitespace-normal text-muted">
														No document access · Allow documents on {sanitize(option.missingAccess.nodeName)}
													</span>
												</span>
											) : (
												<>
													<span className="min-w-0 truncate">{option.label}</span>
													{option.detail && <DropdownMenuHint className="ml-auto">{option.detail}</DropdownMenuHint>}
												</>
											)}
										</DropdownMenuItem>
									);
								})}
								{options.length > 0 && newOptions.length > 0 && <DropdownMenuSeparator />}
								{newOptions.map((option) => (
									<DropdownMenuItem key={option.id} onClick={() => setChosen(option.id)} data-comment-receiver-option={option.id}>
										<DropdownMenuIcon>{option.id === newTarget?.id ? <Check {...uiIcon()} /> : <Plus {...uiIcon()} />}</DropdownMenuIcon>
										<span className="min-w-0 truncate">{option.menuLabel}</span>
									</DropdownMenuItem>
								))}
								{updateNodes.length > 0 && (
									<>
										<DropdownMenuSeparator />
										{updateNodes.map((node) => {
											const nodeName = sanitize(node.nodeName);
											return (
												<DropdownMenuItem
													key={`update:${node.nodeId}`}
													onClick={node.openSettings}
													className="h-auto items-start py-1 text-blue-glyph"
													data-open-node-settings-menu={node.nodeId}
												>
													<DropdownMenuIcon className="mt-0.5 text-blue-glyph">
														<Settings {...uiIcon(14)} />
													</DropdownMenuIcon>
													<span className="min-w-0 whitespace-normal">Open {nodeName} in Settings</span>
												</DropdownMenuItem>
											);
										})}
									</>
								)}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</span>
			</div>
			<DocumentAccessHint target={existingTarget} notify={notify} />
			{!existingTarget && !newTarget && updateNodes.map((node) => <NodeUpdateHint key={node.nodeId} update={node} />)}
			{options.length === 0 && newOptions.length === 0 && (
				<p className="text-meta text-subtle">No agent session is connected. The comments stay with the document.</p>
			)}
			{agents.conversationsFailed && <ConversationsFailed {...agents.conversationsFailed} />}
		</div>
	);
}
