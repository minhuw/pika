/** An agent change in the margin: who, when, what was there before, and the decision. */
import type { AgentChange, DirectPlace, DocAnchor, DocumentSession, EditPair, FallenText } from "@pika/documents";
import { Check, Undo2 } from "lucide-react";
import { useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import { cn } from "../components/ui";
import { Button } from "../components/ui/button";
import { Pressable } from "../components/ui/pressable";
import { useCopyFeedback } from "../lib/clipboard";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { WorkingRing } from "../nodes/workspace/status";
import { DECISION } from "./ChangeBlock";
import { changeCaption, changeDescription, readChange, replacedByOwner } from "./changeDescription";
import { errorText } from "./hooks";
import type { ModeShell } from "./mode";
import { FoldedText } from "./OnlyHere";
import { AuthorMark, cardClass, Time, useAuthorName, useFocusLost } from "./parts";
import { revertedText } from "./revertedText";

export interface ChangeNoteProps {
	change: AgentChange;
	/** All changes of the same edit, also the decided ones: each place can be kept or reverted alone. */
	group?: readonly AgentChange[] | undefined;
	anchor?: DocAnchor | undefined;
	inline?: boolean;
	visiblePlace?: boolean;
	look?: string | undefined;
	active: boolean;
	/** The one filled button of the screen. */
	primary: boolean;
	/** Bulk actions fill only on explicit selection. */
	primaryAll?: boolean;
	readOnly: boolean;
	session: DocumentSession;
	onReveal: () => void;
	onRevealChange?: ((change: AgentChange) => void) | undefined;
	onHistory: () => void;
	onFocusLost?: (() => void) | undefined;
	notify: (message: string, tone: "info" | "error", undo?: () => void, focusUndo?: boolean) => (() => void) | void;
}

const SHOW_ALL = "-ml-1 h-6 rounded-xs px-1 text-meta";
/** A change can touch a hundred places; the note shows the first ones. */
const SHORT_EDITS = 3;

function placeLabelOf(change: AgentChange): string {
	const edit = change.edits?.[0];
	const raw = edit?.label || change.anchors[0]?.label || change.summary;
	return sanitize(raw);
}

function placeSnippetOf(change: AgentChange): string | undefined {
	const edit = change.edits?.[0];
	// A decided change has no pairs any more.
	if (!edit) return sanitize(change.anchors[0]?.quote ?? "").slice(0, 56) || undefined;
	const before = edit.before?.text.replace(/\s+/g, " ").trim();
	const after = edit.after?.text.replace(/\s+/g, " ").trim();
	if (before && after && before !== after) return `${sanitize(before).slice(0, 36)} → ${sanitize(after).slice(0, 36)}`;
	if (after) return sanitize(after).slice(0, 56);
	if (before) return `Deleted ${sanitize(before).slice(0, 48)}`;
	return undefined;
}

function directPlaceSnippet(place: DirectPlace): string | undefined {
	const before = place.before?.text.replace(/\s+/g, " ").trim();
	const after = place.after?.text.replace(/\s+/g, " ").trim();
	if (before && after && before !== after) return `${sanitize(before).slice(0, 36)} → ${sanitize(after).slice(0, 36)}`;
	if (after) return sanitize(after).slice(0, 56);
	if (before) return `Deleted ${sanitize(before).slice(0, 48)}`;
	if (place.detail) return sanitize(place.detail).slice(0, 56);
	return undefined;
}

const PLACE_STATUS = { applied: "Applied", reverted: "Reverted", kept: "Kept", replaced: "Replaced by you" };
type RevertTarget = { changeId: string; placeKey?: string; anchors: readonly DocAnchor[] };
interface PlaceItem {
	id: string;
	label: string;
	snippet: string | undefined;
	/** Only a place that is still applied can be decided. */
	status: keyof typeof PLACE_STATUS;
	revertible: boolean;
	target: RevertTarget;
	/** What the row shows in the document. */
	shown: AgentChange | undefined;
}

/** Every place of the edit, also those that were decided already. */
function placesOf(change: AgentChange, group: readonly AgentChange[] = []): PlaceItem[] {
	if (group.length > 1) {
		return group.map((item) => ({
			id: item.id,
			label: placeLabelOf(item),
			snippet: placeSnippetOf(item),
			status: item.status !== "pending" ? item.status : replacedByOwner(item) ? "replaced" : "applied",
			revertible: item.revertible,
			target: { changeId: item.id, anchors: item.anchors },
			shown: item,
		}));
	}
	return (change.places ?? []).map((place) => ({
		id: place.key,
		label: sanitize(place.label),
		snippet: directPlaceSnippet(place),
		status: place.status === "pending" ? "applied" : place.status,
		revertible: change.revertible,
		target: { changeId: change.id, placeKey: place.key, anchors: place.anchor ? [place.anchor] : change.anchors },
		shown: place.anchor && { ...change, anchors: [place.anchor] },
	}));
}

export function ChangeNote({
	change,
	group,
	anchor = change.anchors[0],
	inline,
	visiblePlace,
	look,
	active,
	primary,
	primaryAll = false,
	readOnly,
	session,
	onReveal,
	onRevealChange,
	onHistory,
	onFocusLost,
	notify,
}: ChangeNoteProps) {
	const nameOf = useAuthorName();
	const authorLabel = nameOf(change.author);
	const ref = useRef<HTMLDivElement>(null);
	const placeItems = placesOf(change, group);
	const many = placeItems.length > 1;
	const open = placeItems.filter((item) => item.status === "applied");
	const revertible = open.filter((item) => item.revertible);
	const replaced = !many && replacedByOwner(change);
	useFocusLost(ref, () => onFocusLost?.());
	const [reverting, setReverting] = useState<string | "all" | false>(false);
	const [refused, setRefused] = useState<string>();
	/** An error stays on screen, and in a text the next attempt says nothing. */
	const unsay = useRef<ReturnType<ModeShell["notify"]>>(undefined);
	const [allEdits, setAllEdits] = useState(false);

	const undoReverts = (reverted: readonly RevertTarget[]) => async () => {
		if (!session.undoRevertChange) return;
		const failures: string[] = [];
		try {
			for (const item of [...reverted].reverse()) {
				const res = await session.undoRevertChange(item.changeId, item.placeKey);
				if (!res.ok) failures.push(res.detail);
			}
			if (failures.length > 0) {
				notify(`Could not undo revert: ${failures[0]}`, "error");
			} else {
				const firstAnchor = reverted[0]?.anchors[0];
				if (firstAnchor && onRevealChange) onRevealChange({ ...change, anchors: [firstAnchor] });
				else onReveal();
			}
		} catch (error) {
			notify(`Could not undo revert: ${errorText(error)}`, "error");
		}
	};

	const revertOne = async (target: RevertTarget, fromGroup: boolean) => {
		if (reverting) return;
		setReverting(target.placeKey ?? target.changeId);
		setRefused(undefined);
		unsay.current?.();
		try {
			const result = await session.revertChange(target.changeId, target.placeKey);
			if (!result.ok) setRefused(result.detail);
			else if (session.table) notify(revertedText(result.kept), "info");
			else if (
				session.undoRevertChange &&
				(fromGroup || target.placeKey !== undefined || change.groupId !== undefined || (change.places?.length ?? 0) > 0)
			) {
				notify(
					fromGroup || target.placeKey !== undefined ? "Reverted 1 place." : "Reverted.",
					"info",
					() => void undoReverts([target])(),
					true,
				);
			}
		} catch (error) {
			const clear = notify(`The change was not reverted: ${errorText(error)}`, "error");
			unsay.current = typeof clear === "function" ? clear : undefined;
		} finally {
			setReverting(false);
		}
	};

	const revertAll = async () => {
		if (reverting || !revertible.length) return;
		if (revertible.length === 1) return await revertOne(revertible[0]!.target, true);
		if (revertible[0]!.target.placeKey === undefined) {
			setReverting("all");
			setRefused(undefined);
			unsay.current?.();
			const done: RevertTarget[] = [];
			const failures: string[] = [];
			try {
				for (const { target } of [...revertible].reverse()) {
					const result = await session.revertChange(target.changeId);
					if (result.ok) done.push(target);
					else failures.push(result.detail);
				}
				if (failures.length) setRefused(failures[0]);
				if (done.length > 0 && session.undoRevertChange) {
					const label = done.length === 1 ? "Reverted 1 place." : `Reverted ${done.length} places.`;
					notify(label, "info", () => void undoReverts(done)(), true);
				}
			} catch (error) {
				unsay.current = notify(`The change was not reverted: ${errorText(error)}`, "error");
			} finally {
				setReverting(false);
			}
			return;
		}
		setReverting("all");
		setRefused(undefined);
		unsay.current?.();
		try {
			const result = await session.revertChange(change.id);
			if (!result.ok) setRefused(result.detail);
			else if (session.undoRevertChange) {
				notify(
					`Reverted ${revertible.length} places.`,
					"info",
					() => void undoReverts([{ changeId: change.id, anchors: change.anchors }])(),
					true,
				);
			}
		} catch (error) {
			const clear = notify(`The change was not reverted: ${errorText(error)}`, "error");
			unsay.current = typeof clear === "function" ? clear : undefined;
		} finally {
			setReverting(false);
		}
	};

	const keepAll = () => {
		if (reverting) return;
		// What is left of one change is kept at once; members of a group are changes of their own.
		for (const id of new Set(open.map((item) => item.target.changeId))) session.keepChange(id);
	};

	const edits = inline || many ? [] : (change.edits ?? []);
	const fallen = (many ? (group ?? [change]) : [change]).flatMap((item) => item.fallen ?? []);
	const place =
		!inline && !many && anchor && (visiblePlace !== undefined || anchor.kind === "element" || anchor.kind === "slide") ? anchor : undefined;
	const caption = changeCaption(change.summary, place);
	const label = sanitize(place?.label || change.summary);
	const summaryText = inline ? changeDescription(change.edits ?? [], change.summary, look) : sanitize(caption.summary);
	const subtitle = sanitize(caption.label);
	const showSubtitle = Boolean(subtitle) && !summaryText.toLowerCase().includes(subtitle.toLowerCase());
	const [only] = open.length === 1 ? open : [];
	/** What the buttons below act on, as they say it. */
	const amount = (count: number) => (open.length === placeItems.length ? `all ${count}` : only ? "remaining" : `remaining ${count}`);
	const amountLabel = (count: number) => (only ? only.label : `${amount(count)} places of ${authorLabel}`);
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: the author button reveals the place from the keyboard.
		<div
			ref={ref}
			onClick={(event) => {
				if ((event.target as Element).closest("button, textarea, a") || !window.getSelection()?.isCollapsed) return;
				onReveal();
			}}
			role="group"
			aria-label={"Change by " + authorLabel + (replaced ? ", Replaced by you" : "")}
			aria-description={inline && !many ? readChange(change.edits ?? []) : undefined}
			data-document-change={
				group && group.filter((item) => item.status === "pending").length > 1 ? (change.groupId ?? change.id) : change.id
			}
			data-replaced={replaced ? "" : undefined}
			data-active={active ? "true" : undefined}
			className={cn("whitespace-normal", cardClass({ active, open: !replaced }))}
		>
			<div className="flex h-6 items-center gap-2" data-note-heading="">
				<Pressable
					type="button"
					onClick={onReveal}
					aria-label={`Show in document: ${label}`}
					className="flex h-5 min-w-0 flex-1 shrink items-center gap-2 rounded-xs text-left"
					data-reveal-change=""
				>
					<AuthorMark author={change.author} />
					<span className="min-w-0 truncate text-meta font-medium text-ink" data-author-name="" {...tip(authorLabel)}>
						{authorLabel}
					</span>
				</Pressable>

				<Time at={change.createdAt} />
			</div>
			<div className="mt-0.5">
				{many ? (
					<div className="mt-1 flex flex-col gap-0.5" data-change-places="">
						<p className="px-1 text-meta text-subtle">Edited {placeItems.length} places</p>
						{(allEdits ? placeItems : placeItems.slice(0, SHORT_EDITS * 2)).map((item) => {
							const itemReverting = reverting === (item.target.placeKey ?? item.target.changeId) || reverting === "all";
							// The last one is decided with the buttons below.
							const decidable = !readOnly && item.status === "applied" && !only;
							return (
								<div key={item.id} className="flex items-center gap-1" data-change-place-row={item.id} data-place-status={item.status}>
									<Pressable
										type="button"
										onClick={() => {
											if (item.shown && onRevealChange) onRevealChange(item.shown);
											else onReveal();
										}}
										title={item.snippet ? `${item.label} · ${item.snippet}` : item.label}
										className="min-w-0 flex-1 shrink flex-col items-stretch gap-0 rounded-xs px-1 py-0.5 text-left hover:bg-hover focus-visible:-outline-offset-2"
									>
										<span className="block truncate text-meta text-ink">{item.label}</span>
										<span className="block truncate text-meta text-subtle">
											{PLACE_STATUS[item.status]}
											{item.snippet && ` · ${item.snippet}`}
										</span>
									</Pressable>
									{decidable && item.revertible && (
										<Button
											type="button"
											size="sm"
											variant="ghost"
											aria-disabled={!!reverting}
											className="size-6 shrink-0 rounded-xs p-0"
											onClick={() => void revertOne(item.target, true)}
											title={`Revert ${item.label}`}
											aria-label={`Revert ${item.label}`}
											data-revert-place={item.id}
										>
											{itemReverting ? <WorkingRing size={14} /> : <Undo2 {...uiIcon(14)} />}
										</Button>
									)}
									{decidable && (
										<Button
											type="button"
											size="sm"
											variant="ghost"
											aria-disabled={!!reverting}
											className="size-6 shrink-0 rounded-xs p-0"
											onClick={() => !reverting && session.keepChange(item.target.changeId, item.target.placeKey)}
											title={`Keep ${item.label}`}
											aria-label={`Keep ${item.label}`}
											data-keep-place={item.id}
										>
											<Check {...uiIcon(14)} />
										</Button>
									)}
								</div>
							);
						})}
						{!allEdits && placeItems.length > SHORT_EDITS * 2 && (
							<Button type="button" variant="ghost" size="xs" onClick={() => setAllEdits(true)} className={SHOW_ALL} data-show-edits="">
								Show all {placeItems.length} places
							</Button>
						)}
					</div>
				) : (
					<div className="pl-7">
						{showSubtitle && (
							<p className="truncate text-meta text-subtle" title={subtitle} data-change-place="">
								{subtitle}
							</p>
						)}
						<p className="line-clamp-2 text-ui leading-[22px] text-ink">
							{summaryText} {!replaced && <span className="text-meta text-subtle">· Applied</span>}
						</p>
						{replaced && <p className="text-meta text-subtle">Replaced by you</p>}
						{!visiblePlace && !edits.length && place?.quote && !label.includes(sanitize(place.quote)) && (
							<p className="line-clamp-2 text-ui leading-[22px] break-words text-muted">{sanitize(place.quote)}</p>
						)}
						{(edits.length === 1 && saysNothing(edits[0]!) ? [] : allEdits ? edits : edits.slice(0, SHORT_EDITS)).map((edit, index) => (
							<Edit
								key={`${index}:${edit.label}`}
								edit={edit}
								visible={!!visiblePlace}
								named={edits.length > 1 || edit.kind === "deleted"}
								onHistory={onHistory}
							/>
						))}
						{!allEdits && edits.length > SHORT_EDITS && (
							<Button type="button" variant="ghost" size="xs" onClick={() => setAllEdits(true)} className={SHOW_ALL} data-show-edits="">
								Show all {edits.length} places
							</Button>
						)}
					</div>
				)}
				{fallen.length > 0 && (
					<div className="mt-1.5 flex flex-col gap-1.5">
						{fallen.map((item) => (
							<FallenCard key={item.id} item={item} />
						))}
					</div>
				)}
				{!replaced && refused && (
					<p role="alert" className="mt-1 text-meta text-red" data-revert-refused="">
						Not reverted. {sanitize(refused)}
					</p>
				)}
				{!readOnly && !replaced && (!many || open.length > 0) && (
					<div className="mt-1.5 flex flex-wrap items-center justify-end gap-1">
						{many ? (
							<>
								{revertible.length > 0 ? (
									<Button
										type="button"
										variant="ghost"
										aria-disabled={!!reverting}
										className={DECISION}
										onClick={() => void revertAll()}
										aria-label={`Revert ${amountLabel(revertible.length)}`}
										data-revert-change=""
									>
										{(reverting === "all" || (reverting && only)) && <WorkingRing size={14} />}
										{reverting === "all" || (reverting && only) ? "Reverting" : `Revert ${amount(revertible.length)}`}
									</Button>
								) : (
									<span className="text-meta text-subtle">Too old to revert alone. Restore a version instead.</span>
								)}
								<Button
									type="button"
									variant={primaryAll ? "default" : "outline"}
									className={primaryAll ? DECISION + " border border-transparent" : DECISION}
									onClick={keepAll}
									aria-label={`Keep ${amountLabel(open.length)}`}
									data-keep-change=""
								>
									<Check {...uiIcon(14)} />
									Keep {amount(open.length)}
								</Button>
							</>
						) : (
							<>
								{change.revertible ? (
									// Not `disabled` while it runs: that would fade the only sign of it, and drop the focus.
									<Button
										type="button"
										variant="ghost"
										aria-disabled={!!reverting}
										className={DECISION}
										onClick={() => void revertOne({ changeId: change.id, anchors: change.anchors }, false)}
										aria-label={"Revert the change of " + authorLabel}
										data-revert-change=""
									>
										{reverting && <WorkingRing size={14} />}
										{reverting ? "Reverting" : "Revert"}
									</Button>
								) : (
									<span className="text-meta text-subtle">Too old to revert alone. Restore a version instead.</span>
								)}
								<Button
									type="button"
									variant={primary ? "default" : "outline"}
									className={primary ? DECISION + " border border-transparent" : DECISION}
									onClick={() => !reverting && session.keepChange(change.id)}
									aria-label={"Keep the change of " + authorLabel}
									data-keep-change=""
								>
									<Check {...uiIcon(14)} />
									Keep
								</Button>
							</>
						)}
					</div>
				)}
			</div>
		</div>
	);
}

/** One sentence: it ends as one, and nothing before that ends one. */
const isSentence = (text: string): boolean => /^[^。！？.!?\n]+[。！？.!?]$/.test(text.trim());

/** The same words before and after, as with a link target, or a place without words, as a divider: the summary says more. */
function saysNothing({ kind, before, after }: EditPair): boolean {
	if (kind === "inserted") return false;
	if (before?.cut) return false;
	return !before?.text.trim() || (after !== undefined && !after.cut && before.text === after.text);
}

function wordsFor(edit: EditPair): string {
	const { kind, before } = edit;
	if (kind === "inserted") return "Added the marked text.";
	const what = kind === "deleted" ? "Deleted" : before && !before.cut && isSentence(before.text) ? "Rewrote this sentence" : "Rewrote this";
	if (saysNothing(edit)) return kind === "deleted" ? "Deleted something without text." : "The words are the same.";
	if (!before?.text) return `${what}. The old text is too long to show here.`;
	return kind === "deleted" ? "Deleted:" : `${what}. Before:`;
}

/** Longer texts show their first lines; about four in a note beside the text. */
const SHORT_CHARS = 120;

function Edit({ edit, named, onHistory, visible }: { visible: boolean; edit: EditPair; named: boolean; onHistory: () => void }) {
	const [whole, setWhole] = useState(false);
	const inserted = edit.kind === "inserted";
	const deleted = edit.kind === "deleted";
	const shown = inserted ? edit.after : saysNothing(edit) ? undefined : edit.before;
	const added = !visible && !inserted && !saysNothing(edit) ? edit.after : undefined;
	const long = Math.max(shown?.text.length ?? 0, added?.text.length ?? 0) > SHORT_CHARS;
	const cut = shown?.cut || added?.cut;
	if (visible && inserted) return null;
	// Editors without inline diff widgets (e.g. Monaco SourceEditor) never render deleted text inline,
	// so always label deleted text explicitly with "Deleted:".
	const prefix = deleted ? wordsFor(edit) : visible ? "" : shown?.text && inserted ? "Added:" : wordsFor(edit);
	return (
		<div className="text-talk text-ink" data-change-edit={edit.kind}>
			{named && edit.label && <p className="mt-1 truncate text-meta text-subtle">{sanitize(edit.label)}</p>}
			<p className={cn("break-words", long && !whole && "line-clamp-5")}>
				{prefix}
				{prefix && shown?.text ? " " : ""}
				{shown?.text &&
					(inserted ? (
						<ins className="whitespace-pre-wrap rounded-xs bg-add px-0.5 text-on-add">{sanitize(shown.text)}</ins>
					) : (
						<del className="whitespace-pre-wrap text-red line-through">{sanitize(shown.text)}</del>
					))}
				{shown?.text && shown.cut && "…"}
			</p>
			{added?.text && (
				<p className={cn("break-words", long && !whole && "line-clamp-5")}>
					After: <ins className="whitespace-pre-wrap rounded-xs bg-add px-0.5 text-on-add">{sanitize(added.text)}</ins>
					{added.cut && "…"}
				</p>
			)}
			{(cut || (long && !whole)) && (
				// What the server cut is only in the history.
				<Button
					type="button"
					variant="ghost"
					size="xs"
					onClick={() => (cut ? onHistory() : setWhole(true))}
					className={SHOW_ALL}
					data-show-all=""
				>
					{cut ? "Show in history" : "Show all"}
				</Button>
			)}
		</div>
	);
}

function FallenCard({ item }: { item: FallenText }) {
	const { copied, failed, copy } = useCopyFeedback();
	return (
		<div className="rounded-sm border border-line border-l-2 border-l-yellow-glyph bg-yellow-soft px-2 py-1.5" data-fallen-text={item.id}>
			<div className="flex items-center justify-between gap-2">
				<span className="min-w-0 truncate text-meta font-medium text-ink">
					{item.place ? `Your words from deleted ${sanitize(item.place)}` : "Your words from a deleted place"}
				</span>
				<Button type="button" size="sm" variant="ghost" className="shrink-0" onClick={() => void copy(item.text)} data-copy-fallen="">
					{failed ? "Copy failed" : copied ? "Copied" : "Copy"}
				</Button>
			</div>
			<div className="mt-0.5">
				<FoldedText text={sanitize(item.text)} />
			</div>
			<Time at={item.at} />
		</div>
	);
}
