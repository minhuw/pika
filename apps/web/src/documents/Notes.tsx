/**
 * One margin for comments and changes. The view gives an element inside its scroller (`ModeHandle.notesHost`), so
 * they move with the text by themselves; only an edit or a new width places them again. Where that element is a strip, a
 * comment is a mark that opens it.
 */
import type { AgentChange, AgentRef, AnchorResolution, DocAnchor, DocumentSession, Thread } from "@pika/documents";
import { rangeIdsOfAnchor, rangeOfAnchor } from "@pika/documents/table";
import { ChevronDown, ChevronLeft, ChevronRight, MessageSquare, PenLine, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { uiIcon } from "../components/icons";
import { Button, cn, IconButton, Pressable, Sheet, SheetContent, SheetTitle } from "../components/ui";
import { Popover, PopoverContent } from "../components/ui/popover";
import { usePhoneBack, usePhoneViewport, useVisualViewportInset } from "../lib/phone";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import type { ChangePlace } from "./ChangeMenu";
import { ChangeNote } from "./ChangeNote";
import { changeCaption, pendingDecision, replacedByOwner } from "./changeDescription";
import { DraftGlyph, DraftNote } from "./DraftNote";
import { AWAY, createMemoryDraftBook, type DraftBook, draftName, noteDrafts } from "./drafts";
import { isComposing, useStore } from "./hooks";
import type { DocumentAgents } from "./host";
import type { ModeHandle } from "./mode";
import { type NoteStack, stackNotes } from "./noteStacks";
import { type ProposalActions, ProposalCard } from "./ProposalCard";
import { useAuthorName } from "./parts";
import { returnFocusTo } from "./returnFocus";
import { BatchBar, hasUnsent, ThreadNote, UnsentGlyph, useLastBatches, waitsForOwner } from "./ThreadNote";
import { awayReplies, type PlacedDraft } from "./useDraftCards";
import { useHeldNotes } from "./useHeldNotes";

/** A host narrower than this holds marks only. */
const NOTE_MIN_PX = 200;
/**
 * Out of sight while its mark is scrolled away. A field in it that is being written in keeps the focus, and with it an
 * unfinished composition.
 */
const AWAY_WITH_MARK =
	"in-data-anchor-hidden:pointer-events-none in-data-anchor-hidden:opacity-0 in-data-anchor-hidden:not-focus-within:invisible";

export interface NotesProps {
	handle: ModeHandle;
	/** A source editor with no rail: marks live in the text, and the chosen note opens as a popover beside its words. */
	anchored?: boolean;
	threads: readonly { item: Thread; place: AnchorResolution | undefined; order?: number }[];
	changes?: readonly ChangePlace[];
	/** What was not posted, and which of it needs a card of its own. */
	drafts?: DraftBook;
	draftCards?: readonly PlacedDraft[];
	/** An independent scroll area when the mode cannot place notes next to content. */
	flow?: boolean;
	wide?: boolean;
	overlay?: boolean;
	summaries?: ReadonlyMap<string, string>;
	activeChange?: string | null;
	/** Start with resolved comments shown, as in the explicit all-comments list. */
	showResolved?: boolean;
	/** Only explicit navigation takes focus from the editor. */
	navigation?: { id: string } | undefined;
	proposalActions?: ProposalActions;
	onChange?: (id: string | null) => void;
	/** Hover-only highlight (slides/diagram): never becomes the explicit selection that owns the filled Keep. */
	onHoverChange?: (id: string | null) => void;
	onHoverThread?: (id: string | null) => void;
	onShowChange?: (item: ChangePlace) => void;
	onChangeFocusLost?: () => void;
	onOpenMark?: () => void;
	onHistory?: () => void;
	/** Changes when places moved without an edit. */
	revision: number;
	session: DocumentSession;
	agents: DocumentAgents;
	lastAgent: AgentRef | undefined;
	activeThread: string | null;
	/** Also the decided ones, which a card with several places still shows. */
	allChanges?: readonly AgentChange[];
	readOnly: boolean;
	onThread: (id: string | null) => void;
	onReveal: (anchor: DocAnchor) => void;
	notify: (message: string, tone: "info" | "error", undo?: () => void, focusUndo?: boolean) => (() => void) | void;
}

/** Whether the host has room for whole notes, and not only for marks. */
export function useWide(host: HTMLElement | undefined): boolean {
	const [wide, setWide] = useState(() => host !== undefined && host.clientWidth >= NOTE_MIN_PX);
	useLayoutEffect(() => {
		if (!host) return setWide(false);
		const measure = () => setWide(host.clientWidth >= NOTE_MIN_PX);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(host);
		return () => observer.disconnect();
	}, [host]);
	return wide;
}

type Note = { id: string; order: number; anchor?: DocAnchor; height: number } & (
	| { thread: NotesProps["threads"][number] }
	| { change: ChangePlace }
	| { draft: PlacedDraft }
	| { resolved: number }
);
const ofChange = (id: string) => "change:" + id;
const ofThread = (id: string) => "thread:" + id;
const markOf = (node: Node | null) => {
	const el = node instanceof Element ? node : node?.parentElement;
	const mark = el?.closest<HTMLElement>("[data-doc-thread], [data-doc-change], [data-old-words], [data-mark-change], [data-mark-thread]");
	if (!mark) return;
	const { docThread = mark.dataset.markThread, docChange = mark.dataset.markChange, oldWords } = mark.dataset;
	return docThread ? ofThread(docThread) : docChange || oldWords ? ofChange((docChange || oldWords)!) : undefined;
};
function changeMarkLabel(item: ChangePlace) {
	if ("edit" in item) return "Proposal · " + item.edit.label;
	const { label, summary } = changeCaption(item.change.summary, item.anchor);
	return [replacedByOwner(item.change) ? "Replaced by you" : "Change", label, summary].filter(Boolean).join(" · ");
}

function canMove() {
	return !document.activeElement?.closest("[data-note-card] textarea,[data-note-card] input,[data-note-card] [contenteditable=true]");
}
function useStacks(
	handle: NotesProps["handle"],
	notes: Note[],
	flow: boolean,
	revision: number,
	session: DocumentSession,
	anchored: boolean,
) {
	// The canvas has its own margin scroller. Stack the items on the
	// visible page by their screen positions, keeping the others in order.
	const type = session.summary.get()?.type;
	const canvas = flow && (type === "slides" || type === "diagram");
	const ordered = flow && !canvas;
	const [stacks, setStacks] = useState<NoteStack[]>([]);
	const last = useRef(new Map<string, number>());
	const host = handle.notesHost;
	const lastHost = useRef(host);
	if (lastHost.current !== host) {
		lastHost.current = host;
		last.current.clear();
	}
	const inputs = useRef(notes);
	inputs.current = notes;
	const measure = useCallback(() => {
		const commit = (positions: { id: string; height: number; top: number | undefined }[]) => {
			let bottom = positions.reduce((lowest, { top, height }) => (top === undefined ? lowest : Math.max(lowest, top + height + 20)), 0);
			const next = stackNotes(
				positions
					.map(({ id, height, top }) => {
						const y = top ?? bottom;
						bottom = Math.max(bottom, y + height + 20);
						return { id, height, top: y };
					})
					.sort((a, b) => a.top - b.top),
			);
			setStacks((was) =>
				was.length === next.length &&
				was.every(
					(group, i) => group.top === next[i]!.top && group.height === next[i]!.height && group.ids.join(" ") === next[i]!.ids.join(" "),
				)
					? was
					: next,
			);
		};
		if (anchored) {
			commit(
				inputs.current.map((note) => {
					const { id, height, anchor } = note;
					if ("thread" in note && note.thread.place?.state === "detached") return { id, height, top: undefined };
					const y = anchor ? handle.noteOffset?.(anchor) : undefined;
					return { id, height, top: typeof y === "number" && Number.isFinite(y) ? Math.max(0, Math.round(y)) : undefined };
				}),
			);
			return;
		}
		if (!host) return;
		// Do not reuse the positions of items from a previous page.
		if (canvas) last.current.clear();
		const base = host.getBoundingClientRect().top;
		const inset = host.clientWidth < NOTE_MIN_PX ? 12 : 20;
		const words = new Map<string, HTMLElement>();
		for (const el of handle.wordsHost?.querySelectorAll<HTMLElement>("[data-doc-change],[data-old-words],[data-doc-thread]") ?? []) {
			const { docThread, docChange, oldWords } = el.dataset;
			if (docThread && !words.has(ofThread(docThread))) words.set(ofThread(docThread), el);
			const id = docChange || oldWords;
			if (id && !words.has(ofChange(id))) words.set(ofChange(id), el);
		}
		const positions = inputs.current.map((note) => {
			const { id, height, anchor } = note;
			if ("thread" in note && note.thread.place?.state === "detached") return { id, height, top: undefined };
			const el =
				words.get(id) ??
				("change" in note && "change" in note.change && note.change.group
					? note.change.group.map((c) => words.get(ofChange(c.id))).find(Boolean)
					: undefined);
			const rect =
				el?.getClientRects()[0] ??
				(anchor
					? handle.notePlace
						? handle.notePlace(anchor)
						: handle.rectOf(anchor)
					: "change" in note
						? handle.deletedChangeRect?.(note.change.id)
						: null);
			if (rect && rect !== "elsewhere" && Number.isFinite(rect.top))
				last.current.set(id, Math.max(0, Math.round(rect.top - base + Math.min(rect.height, 22) / 2 - inset)));
			const top = last.current.get(id);
			return { id, height, top };
		});
		commit(positions);
	}, [anchored, host, handle, canvas]);
	const key = notes.map((note) => note.id + ":" + note.order + ":" + note.height).join(" ");
	useLayoutEffect(() => {
		void key;
		void revision;
		if (!ordered) measure();
	}, [ordered, key, revision, measure]);
	useEffect(() => {
		if (ordered || anchored || !host) return;
		let frame = 0;
		const later = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(measure);
		};
		// The editor maps its marks through every local keystroke. Read the
		// rectangles together after a burst, without forcing layout for every key.
		let timer: ReturnType<typeof setTimeout> | undefined;
		const edited = () => {
			if (inputs.current.length < 20) return later();
			clearTimeout(timer);
			timer = setTimeout(later, 150);
		};
		const observer = new ResizeObserver(later);
		observer.observe(host);
		session.doc.on("update", edited);
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame);
			clearTimeout(timer);
			session.doc.off("update", edited);
		};
	}, [anchored, host, session, measure, ordered]);
	return ordered ? notes.map(({ id, height }) => ({ ids: [id], height, top: 0 })) : stacks;
}

const NOTE_POPOVER = "w-[288px] rounded-sm border-0 bg-page p-0 motion-reduce:transition-none";

/** The note of a source editor, beneath its words: the same card, anchored to the place and following it on scroll. */
function AnchoredNotePopover({
	handle,
	anchor,
	popoverId,
	label,
	data,
	onDismiss,
	children,
}: {
	handle: ModeHandle;
	anchor: DocAnchor | undefined;
	popoverId: string;
	label: string;
	data: { thread: boolean; change: boolean };
	onDismiss: () => void;
	children: ReactNode;
}) {
	const latest = useRef({ handle, anchor, onDismiss });
	useLayoutEffectLatest(latest, { handle, anchor, onDismiss });
	/** Null until the words are measured: the card has no place of its own to fall back to. */
	const [box, setBox] = useState<DOMRect | null>(null);
	const seen = useRef(false);
	const frame = useRef(0);
	const refresh = useCallback(() => {
		const now = latest.current;
		if (!now.anchor) return setBox(null);
		let at = now.handle.rectOf(now.anchor);
		if (!at && !seen.current) {
			// Opened from a stack or the list, its words can be out of view. An editor not laid out yet tells `watchViewport` when it is.
			now.handle.scrollTo?.(now.anchor);
			at = now.handle.rectOf(now.anchor);
		}
		if (at) seen.current = true;
		else if (seen.current) {
			const place = now.handle.notePlace?.(now.anchor);
			if (place && place !== "elsewhere") return now.onDismiss();
		}
		setBox(at);
	}, []);
	useLayoutEffect(() => {
		refresh();
	}, [anchor, handle, refresh]);
	useEffect(() => {
		const schedule = () => {
			if (typeof requestAnimationFrame === "undefined") {
				refresh();
				return;
			}
			if (frame.current) return;
			frame.current = requestAnimationFrame(() => {
				frame.current = 0;
				refresh();
			});
		};
		const stop = handle.watchViewport?.(schedule);
		window.addEventListener("scroll", schedule, true);
		window.addEventListener("resize", schedule);
		return () => {
			stop?.();
			window.removeEventListener("scroll", schedule, true);
			window.removeEventListener("resize", schedule);
			if (typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(frame.current);
		};
	}, [handle, refresh]);
	if (!box) return null;
	const virtual = { getBoundingClientRect: () => box };
	return (
		<PopoverContent
			id={popoverId}
			anchor={virtual}
			collisionBoundary={handle.noteArea ?? handle.wordsHost?.closest("[data-document-canvas-area]") ?? undefined}
			collisionPadding={8}
			// Below the words or above them, never beside: in a split view the preview is there.
			side="bottom"
			align="start"
			collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
			className={cn(NOTE_POPOVER, "max-w-(--available-width)")}
			aria-label={label}
			initialFocus={false}
			finalFocus={false}
			data-source-note-popover=""
			data-thread-popover={data.thread ? "" : undefined}
			data-change-popover={data.change ? "" : undefined}
		>
			{children}
		</PopoverContent>
	);
}

/** Keeps a ref in step with the newest props before the next effect reads it. */
function useLayoutEffectLatest<T>(ref: { current: T }, value: T): void {
	useLayoutEffect(() => {
		ref.current = value;
	});
}

export function Notes(props: NotesProps) {
	const { handle, session, agents, lastAgent, activeThread, readOnly, flow = false, onThread, onReveal, notify } = props;
	const anchored = props.anchored === true;
	const host = handle.notesHost;
	const measured = useWide(props.wide === undefined ? (anchored ? undefined : host) : undefined);
	const wide = anchored ? false : (props.wide ?? measured);
	const batches = useLastBatches(session.batches);
	const [showResolved, setShowResolved] = useState(props.showResolved === true);
	const root = useRef<HTMLUListElement>(null);
	const activeCard = useRef<HTMLDivElement>(null);
	const [byMark, setByMark] = useState<string>();
	const popoverId = useId();
	const [pointed, setPointed] = useState<string>();
	const prefer = useRef(new Map<string, number>());
	// Only front cards mount. Browsing a neighbouring card with an arrow
	// must not discard a reply, or submit it just to keep it around.
	const [ownDrafts] = useState(() => createMemoryDraftBook());
	const kept = props.drafts ?? ownDrafts;
	const drafts = useRef(noteDrafts(kept));
	drafts.current = noteDrafts(kept);
	const sequence = useRef(0);
	const delay = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const cancel = useCallback(() => clearTimeout(delay.current), []);
	const unsent = props.threads.filter(({ item }) => hasUnsent(item)).map(({ item }) => item);
	const [inView, setInView] = useState<Set<string>>(() => new Set());
	useLayoutEffect(() => {
		if (!flow) return;
		const visible = new Set<string>();
		for (const item of props.changes ?? []) {
			if (!("change" in item) || !item.anchor) continue;
			// Monaco / source and canvas editors never render deleted text inline.
			if (item.change.edits?.length && item.change.edits.every((edit) => edit.kind === "deleted")) continue;
			const rect = handle.rectOf(item.anchor);
			if (rect && rect.top < window.innerHeight && rect.bottom > 0) visible.add(item.id);
		}
		setInView((old) => (old.size === visible.size && [...old].every((id) => visible.has(id)) ? old : visible));
	}, [flow, handle, props.changes, props.revision]);
	const notes: Note[] = [];
	const resolved = props.threads.filter(({ item }) => item.status === "resolved").length;
	for (const entry of props.threads) {
		const { item, place } = entry;
		if (item.status === "resolved" && !showResolved) continue;
		if (!flow && handle.notePlace?.(item.anchor) === "elsewhere") continue;
		notes.push({
			id: ofThread(item.id),
			thread: entry,
			order: entry.order ?? (place?.state === "attached" ? place.order : Number.MAX_VALUE),
			anchor: item.anchor,
			height: 148,
		});
	}
	for (const change of props.changes ?? []) {
		// A narrow source margin belongs to the visible file. The wide
		// column and Next change can still take the reader to another file.
		if (!flow && change.anchor && handle.notePlace?.(change.anchor) === "elsewhere") continue;
		notes.push({
			id: ofChange(change.id),
			order: change.order,
			change,
			...(change.anchor && { anchor: change.anchor }),
			height: change.inline ? 96 : 158,
		});
	}
	// Of another file, a text that was not posted has its mark here at the end: nothing else would say that it exists.
	const isAway = (anchor: DocAnchor) => !flow && handle.notePlace?.(anchor) === "elsewhere";
	const unpostedTexts = useStore(kept.shape);
	const own = props.draftCards ?? [];
	for (const entry of [
		...own,
		...awayReplies(readOnly ? [] : unpostedTexts, props.threads, isAway).filter(
			({ item }) => !own.some((other) => other.item.id === item.id),
		),
	]) {
		const { item, place, order } = entry;
		const away = isAway(item.anchor);
		const isPlaced = !away && place?.state !== "detached";
		notes.push({
			id: "draft:" + item.id + (away ? AWAY : ""),
			draft: entry,
			order: away ? Number.MAX_VALUE : order,
			...(isPlaced && { anchor: item.anchor }),
			height: 148,
		});
	}
	if (resolved && !props.overlay) notes.push({ id: "resolved", order: Number.MAX_VALUE, resolved, height: 32 });
	notes.sort((a, b) => a.order - b.order);
	const byId = new Map(notes.map((note) => [note.id, note]));
	// A text that was not posted lies on top of its stack, a card of its own first, until the owner turns to another card.
	for (const { id } of notes)
		if (drafts.current.has(id) && !prefer.current.has(id)) prefer.current.set(id, id.startsWith("draft:") ? 0.6 : 0.5);
	const nextGroups = useStacks(handle, notes, flow, props.revision, session, anchored);
	const selected = activeThread ? ofThread(activeThread) : props.activeChange ? ofChange(props.activeChange) : undefined;
	// The card of a text that was just closed ends a hold as a selected one does: it has to be seen.
	const { groups, lock, hold, press, release, unlock } = useHeldNotes(
		root,
		host,
		wide,
		nextGroups,
		pointed?.startsWith("draft:") ? pointed : selected,
	);
	// Beside its words only the selected card is open, or a text that was not posted: that one has no mark to select.
	const current = anchored ? (selected ?? pointed) : (pointed ?? selected);
	const fromWords = useRef<string | undefined>(undefined);
	const front = (id: string | undefined) => {
		if (id) prefer.current.set(id, ++sequence.current);
		setPointed(anchored && !id?.startsWith("draft:") ? undefined : id);
	};
	// It closed with its file, and must not open again when the owner comes back to that file.
	if (anchored && pointed && !byId.has(pointed)) setPointed(undefined);
	// A marker may refer to a card outside the visible part of an
	// independent column. Bring it into view without taking editor focus.
	const revealCard = useCallback((id: string) => {
		const item = [...(root.current?.children ?? [])].find((node) => node.getAttribute("data-note") === id);
		item?.scrollIntoView?.({ block: "nearest" });
	}, []);
	const onWord = useRef<((id: string, hover?: boolean) => void) | undefined>(undefined);
	onWord.current = (id, hover) => {
		if (!canMove() || !byId.has(id)) return;
		// Passing a different line on the way to the selection bar must
		// not put its card over the actions. Clicking still opens that card.
		if (hover && !wide && handle.wordsHost) {
			const bar = host?.closest("[data-document-canvas-area]")?.querySelector<HTMLElement>("[data-document-floating]");
			if (bar && !bar.inert && getComputedStyle(bar).visibility === "visible") return;
		}
		if (
			current &&
			current !== id &&
			drafts.current.has(current) &&
			(!wide || groups.some((group) => group.ids.includes(id) && group.ids.includes(current)))
		)
			return;
		if (flow && current === id) revealCard(id);
		const type = session.summary.get()?.type;
		if (hover && wide && (type === "slides" || type === "diagram") && id !== selected) {
			const note = byId.get(id)!;
			if ("change" in note) {
				props.onHoverChange?.(note.change.id);
				props.onHoverThread?.(null);
			} else if ("thread" in note) {
				props.onHoverThread?.(note.thread.item.id);
				props.onHoverChange?.(null);
			}
		}
		unlock();
		fromWords.current = id;
		front(id);
		setByMark(undefined);
	};
	useEffect(() => {
		const editor = handle.wordsHost ?? host?.closest("[data-document-canvas-area]")?.querySelector<HTMLElement>("[data-document-canvas]");
		if (!editor) return;

		const clearHover = () => {
			props.onHoverChange?.(null);
			props.onHoverThread?.(null);
		};
		const point = (id?: string) => {
			cancel();
			if (id) delay.current = setTimeout(() => onWord.current?.(id, true), 120);
			else clearHover();
		};
		const move = (event: PointerEvent) => point(event.buttons ? undefined : markOf(event.target as Node));
		const source = (event: Event) => point((event as CustomEvent<string>).detail);
		const leave = () => {
			cancel();
			clearHover();
		};
		const caret = () => {
			const selection = document.getSelection();
			if (!selection?.isCollapsed || !editor.contains(selection.anchorNode) || document.activeElement !== editor) {
				clearHover();
				return;
			}
			const id = markOf(selection.anchorNode);
			if (id) onWord.current?.(id);
			else clearHover();
		};
		const focus = (event: Event) => {
			const id = markOf(event.target as Node);
			if (id) onWord.current?.(id);
		};
		if (!handle.wordsHost) editor.addEventListener("click", focus, true);
		editor.addEventListener("pointermove", move, true);
		editor.addEventListener("document-mark-hover", source);
		editor.addEventListener("pointerleave", leave);
		editor.addEventListener("focusin", focus);
		document.addEventListener("selectionchange", caret);
		return () => {
			leave();
			editor.removeEventListener("click", focus, true);
			editor.removeEventListener("pointermove", move, true);
			editor.removeEventListener("document-mark-hover", source);
			editor.removeEventListener("pointerleave", leave);
			editor.removeEventListener("focusin", focus);
			document.removeEventListener("selectionchange", caret);
		};
	}, [handle.wordsHost, host, cancel]);
	const dismiss = () => {
		cancel();
		props.onHoverChange?.(null);
		props.onHoverThread?.(null);
		front(undefined);
		setByMark(undefined);
		onThread(null);
		props.onChange?.(null);
	};
	const choose = (id: string, focus = false) => {
		const item = byId.get(id);
		if (!item) return;
		cancel();
		props.onHoverChange?.(null);
		props.onHoverThread?.(null);
		fromWords.current = undefined;
		front(id);
		if (focus) {
			props.onOpenMark?.();
			setByMark(id);
		}
		if ("thread" in item) onThread(item.thread.item.id);
		else if ("change" in item) props.onChange?.(item.change.id);
		else if (anchored) {
			onThread(null);
			props.onChange?.(null);
		}
	};
	const draftCards = props.draftCards;
	const seenDrafts = useRef(draftCards);
	useEffect(() => {
		// The field at the words was closed: its text comes to the front of the stack, or it would seem lost. A strip has its mark.
		const fresh = draftCards?.find(({ item }) => !seenDrafts.current?.some((was) => was.item.id === item.id));
		seenDrafts.current = draftCards;
		if (!fresh || !wide) return;
		prefer.current.set("draft:" + fresh.item.id, ++sequence.current);
		setPointed("draft:" + fresh.item.id);
	}, [draftCards, wide]);
	const visible = groups.flatMap((group) => {
		const ids = group.ids.filter((id) => byId.has(id));
		if (!ids.length) return [];
		const first = ids.reduce((best, id) => ((prefer.current.get(id) ?? 0) > (prefer.current.get(best) ?? 0) ? id : best));
		const id = current && ids.includes(current) ? current : first;
		return [{ ...group, ids, id, item: byId.get(id)! }];
	});
	const mark = useCallback(
		(id: string) =>
			(host ? [...host.querySelectorAll<HTMLElement>("[data-note-mark]")].find((el) => el.dataset.noteMark === id) : undefined) ?? null,
		[host],
	);
	const lastUnsent = unsent.at(-1);
	const bar = !readOnly && lastUnsent && (
		<BatchBar session={session} threads={unsent} agents={agents} lastAgent={lastAgent} notify={notify} counted={!wide} />
	);
	const active = visible.find((group) => group.id === current);
	useLayoutEffect(() => {
		// A page change can regroup cards without changing the active id.
		if (flow && current && active?.ids[0]) revealCard(current);
	}, [flow, current, revealCard, active?.ids[0]]);
	const open = !wide && active && !("resolved" in active.item) ? active : undefined;

	// A stack's mark can sit several lines above its active words. The
	// positioning anchor spans the words and the line below, including the
	// gap between paragraphs. A selection toolbar can extend it further.
	const openId = open?.id;
	const [inset, setInset] = useState(0);
	useLayoutEffect(() => {
		const area = handle.noteArea;
		const button = openId && mark(openId);
		if (!area || !button) {
			setInset(0);
			return;
		}
		// The mark stays at the window edge. When a row opens or closes
		// alongside the grid, only the floating card needs to move.
		const measure = () => setInset(Math.max(0, button.getBoundingClientRect().right - area.getBoundingClientRect().right + 8));
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(area);
		return () => observer.disconnect();
	}, [openId, mark, handle.noteArea]);
	useLayoutEffect(() => {
		// The same words can move after a reflow or a change to the stack.
		void props.revision;
		void groups;
		if (!openId || !handle.wordsHost) return;
		const button = mark(openId);
		const anchor = button?.querySelector<HTMLElement>("[data-note-anchor]");
		if (!button || !anchor) return;
		const words = [...handle.wordsHost.querySelectorAll<HTMLElement>("[data-doc-change],[data-old-words],[data-doc-thread]")].filter(
			(el) => markOf(el) === openId,
		);
		const word = words[0];
		if (!word) {
			anchor.style.removeProperty("--note-clearance");
			return;
		}
		const line = Number.parseFloat(getComputedStyle(word).lineHeight) || 24;
		const bottom = Math.max(...words.map((el) => el.getBoundingClientRect().bottom));
		// A short paragraph may wrap once at this width. Keep its next
		// paragraph's first line clear too, without jumping past long blocks.
		const next = word.closest("p,h1,h2,h3,h4,h5,h6")?.nextElementSibling;
		let clear = bottom + line * 1.5;
		if (next) {
			const rect = next.getBoundingClientRect();
			if (rect.top <= bottom + 2 * line) {
				const height = Number.parseFloat(getComputedStyle(next).lineHeight) || line;
				clear = Math.max(clear, Math.min(rect.bottom, rect.top + height));
			}
		}
		const gap = Math.max(0, clear - button.getBoundingClientRect().bottom);
		anchor.style.setProperty("--note-clearance", -(gap + button.clientTop) + "px");
	}, [openId, handle.wordsHost, mark, groups, props.revision]);
	// Only a card opened from this stack should return focus to its mark.
	// Clicking into the document to dismiss it must leave the new selection focused.
	const fromMark = !!byMark && !!open?.ids.includes(byMark);
	const nameOf = useAuthorName();
	const phone = usePhoneViewport();
	usePhoneBack(phone && !!open, dismiss);
	const viewportInset = useVisualViewportInset(phone && !!open);
	// Solid Keep ownership: explicit selection first; otherwise the docked agent's own waiting
	// card; otherwise the first fully visible actionable front card. Hover never steals it.
	// Cards taller than the scroller count as visible when their top is inside the host.
	const [fullyVisible, setFullyVisible] = useState<ReadonlySet<string>>(() => new Set());
	const visibleKey = visible.map((group) => group.id).join(" ");
	useEffect(() => {
		const hostEl = root.current;
		if (!hostEl || typeof IntersectionObserver === "undefined") return;
		// The portaled <ul> itself never scrolls; observe against the nearest scrolling ancestor.
		const scrollerOf = (el: Element | null): Element | null => {
			for (let parent = el?.parentElement ?? null; parent; parent = parent.parentElement) {
				const style = getComputedStyle(parent);
				if (/auto|scroll|overlay/.test(style.overflowY)) return parent;
			}
			return null;
		};
		const scrollRoot = scrollerOf(hostEl) ?? hostEl;
		const rootHeight = () => scrollRoot.clientHeight;
		const io = new IntersectionObserver(
			(entries) => {
				setFullyVisible((prev) => {
					const next = new Set(prev);
					let changed = false;
					for (const entry of entries) {
						const id = entry.target.getAttribute("data-note");
						if (!id) continue;
						const height = rootHeight();
						const tall = entry.boundingClientRect.height > height;
						const inside = tall ? entry.boundingClientRect.top >= 0 && entry.boundingClientRect.top < height : entry.intersectionRatio >= 1;
						if (inside && !next.has(id)) {
							next.add(id);
							changed = true;
						}
						if (!inside && next.has(id)) {
							next.delete(id);
							changed = true;
						}
					}
					return changed ? next : prev;
				});
			},
			{ threshold: [0, 1], root: scrollRoot },
		);
		hostEl.querySelectorAll("[data-note]").forEach((el) => io.observe(el));
		return () => io.disconnect();
	}, [host, visibleKey]);
	const actionableOf = (noteItem: (typeof visible)[number]["item"]): boolean => {
		if (readOnly || "resolved" in noteItem || "draft" in noteItem || "thread" in noteItem) return false;
		const change = noteItem.change;
		if ("change" in change) {
			return pendingDecision(change.change);
		}
		return change.edit.state === "open";
	};
	const explicitId = selected && visible.some((group) => group.id === selected && actionableOf(group.item)) ? selected : undefined;
	const primaryId = (() => {
		if (explicitId) return explicitId;
		// Docked approval precedence: while the docked agent itself waits, the screen's one filled
		// action is its approval — no card Keep fills beside it.
		const docked = (agents.targets ?? []).find((target) => target.id === agents.activeId);
		if (docked?.mark === "waiting") return undefined;
		const firstVisible = visible.find((group) => actionableOf(group.item) && fullyVisible.has(group.id));
		return firstVisible?.id;
	})();

	const card = (group: (typeof visible)[number]) => {
		const { item, id, ids } = group;
		const index = ids.indexOf(id);
		const isActive = id === current;
		const primary = id === primaryId;
		const arrow = (step: number) => choose(ids[(index + step + ids.length) % ids.length]!);
		const move = (step: number) => {
			if (canMove()) arrow(step);
		};
		const behind = wide ? ids.find((entry) => entry !== id && drafts.current.has(entry)) : undefined;
		const cardContent = () => {
			if ("resolved" in item)
				return (
					<Button
						type="button"
						size="sm"
						variant="ghost"
						data-toggle-resolved=""
						className="rounded-sm px-1 text-meta"
						aria-label={"Resolved comments (" + item.resolved + ")"}
						aria-expanded={showResolved}
						onClick={() => setShowResolved(!showResolved)}
					>
						<ChevronDown {...uiIcon(14)} className={cn(!showResolved && "-rotate-90")} />
						{wide && "Resolved "}
						{item.resolved}
					</Button>
				);
			if ("thread" in item) {
				const { item: thread, place } = item.thread;
				return (
					<ThreadNote
						key={id}
						drafts={kept}
						thread={thread}
						place={place}
						batch={batches.get(thread.id)}
						active={isActive}
						withPlace={flow || place?.state === "detached"}
						readOnly={readOnly}
						session={session}
						agents={agents}
						onReveal={() => {
							choose(id);
							onReveal(thread.anchor);
						}}
						onActivate={() => {
							choose(id);
							if (flow && (place?.state !== "detached" || rangeIdsOfAnchor(thread.anchor))) onReveal(thread.anchor);
						}}
						onFocusLost={() => (wide ? root.current?.focus({ preventScroll: true }) : handle.focus())}
						notify={notify}
					/>
				);
			}
			if ("draft" in item) {
				const { anchor } = item.draft.item;
				return (
					<DraftNote
						key={id}
						entry={item.draft}
						drafts={kept}
						session={session}
						active={isActive}
						withPlace={flow || id.endsWith(AWAY) || item.draft.place?.state === "detached"}
						onReveal={() => {
							choose(id);
							onReveal(anchor);
						}}
						onActivate={() => choose(id)}
						onPosted={onThread}
						onFocusLost={() => (wide ? root.current?.focus({ preventScroll: true }) : handle.focus())}
						notify={notify}
					/>
				);
			}
			const { change } = item;

			return "change" in change ? (
				<ChangeNote
					key={id}
					inline={change.inline}
					look={change.look}
					onFocusLost={props.onChangeFocusLost}
					change={change.change}
					group={
						change.change.groupId === undefined ? undefined : props.allChanges?.filter((item) => item.groupId === change.change.groupId)
					}
					{...(flow && {
						visiblePlace:
							inView.has(change.id) && !(change.change.edits?.length && change.change.edits.every((edit) => edit.kind === "deleted")),
					})}
					anchor={change.anchor}
					active={isActive}
					primary={primary}
					primaryAll={id === explicitId}
					session={session}
					readOnly={readOnly}
					onReveal={() => props.onShowChange?.(change)}
					onRevealChange={(member) =>
						props.onShowChange?.({ ...change, change: member, ...(member.anchors[0] && { anchor: member.anchors[0] }) })
					}
					onHistory={() => props.onHistory?.()}
					notify={notify}
				/>
			) : (
				props.proposalActions && (
					<ProposalCard
						key={id}
						summary={props.summaries?.get(change.id)}
						inline={change.inline}
						look={change.look}
						active={isActive}
						onFocusLost={props.onChangeFocusLost}
						proposal={change.proposal}
						edit={change.edit}
						actions={props.proposalActions}
						onReveal={(edit) => props.onShowChange?.({ ...change, edit, ...(edit.anchor && { anchor: edit.anchor }) })}
						primary={primary}
						primaryAll={id === explicitId}
					/>
				)
			);
		};
		return (
			<div
				className={cn(
					"relative isolate",
					ids.length > 1 && (ids.length > 9 ? "[&_[data-note-heading]]:pr-24" : "[&_[data-note-heading]]:pr-20"),
					wide && ids.length > 1 && "mb-2",
					behind && "[&_[data-note-heading]]:pr-28!",
				)}
				ref={isActive ? activeCard : undefined}
				data-note-card={id}
				data-stack-size={ids.length}
				onPointerEnter={(event) => {
					hold(event.currentTarget);
					cancel();
					if (canMove()) front(id);
				}}
				onPointerDownCapture={(event) => press(event.currentTarget)}
				onKeyDownCapture={(event) => {
					if (!event.repeat && (event.key === " " || event.key === "Enter") && (event.target as Element).closest("button")) {
						press(event.currentTarget, event.key);
					}
				}}
				onPointerLeave={release}
				onBlurCapture={release}
				onFocusCapture={(event) => {
					hold(event.currentTarget);
					front(id);
				}}
			>
				{ids.length > 1 && (
					<>
						{wide && ids.length > 2 && (
							<div aria-hidden="true" className="absolute inset-x-2 top-2 -bottom-2 -z-20 rounded-sm border border-line-strong bg-page" />
						)}
						{wide && (
							<div aria-hidden="true" className="absolute inset-x-1 top-1 -bottom-1 -z-10 rounded-sm border border-line-strong bg-page" />
						)}
						<div className="absolute top-2 right-1.5 z-10 flex h-6 items-center gap-0.5 text-meta text-subtle tnum" data-stack-count="">
							{behind && (
								<IconButton
									type="button"
									label="Show the text that was not posted"
									size="icon-xs"
									variant="ghost"
									className="rounded-xs"
									{...tip("Not posted")}
									onClick={() => choose(behind)}
									data-draft-behind=""
								>
									<DraftGlyph {...uiIcon(14)} />
								</IconButton>
							)}
							<IconButton
								type="button"
								label="Previous card"
								size="icon-xs"
								variant="ghost"
								className="rounded-xs"
								onClick={() => move(-1)}
							>
								<ChevronLeft {...uiIcon(14)} />
							</IconButton>
							<span aria-live="polite">
								{index + 1}/{ids.length}
							</span>
							<IconButton type="button" label="Next card" size="icon-xs" variant="ghost" className="rounded-xs" onClick={() => move(1)}>
								<ChevronRight {...uiIcon(14)} />
							</IconButton>
						</div>
					</>
				)}
				{cardContent()}
			</div>
		);
	};
	useLayoutEffect(() => {
		if (flow) return;
		const list = root.current;
		if (!list) return;
		const layout = () => {
			const nodes = [...list.children] as HTMLElement[];
			const heights = nodes.map((el) => el.offsetHeight);
			let floor = 0;
			for (const [index, el] of nodes.entries()) {
				// Keep the pressed stack and the ones above it in place. A reply
				// may still grow downwards and make room below the held stack.
				const held = lock && (lock.heights.has(el.dataset.note!) || lock.node.dataset.noteCard === el.dataset.note);
				const top = held && el.style.top ? Number.parseFloat(el.style.top) : Math.max(floor, Number(el.dataset.top));
				el.style.top = top + "px";
				floor = top + heights[index]! + (wide ? 12 : 4);
			}
		};
		layout();
		const observer = new ResizeObserver(layout);
		for (const node of list.children) observer.observe(node);
		return () => observer.disconnect();
	}, [flow, wide, groups, host, lock]);
	const navigation = props.navigation;
	const visited = useRef<{ step: typeof navigation; card: HTMLElement }>(undefined);
	useLayoutEffect(() => {
		if (!selected) return;
		if (navigation && selected === ofChange(navigation.id) && navigation !== visited.current?.step) {
			cancel();
			fromWords.current = undefined;
		}
		if (selected !== fromWords.current) {
			if (navigation && selected === ofChange(navigation.id)) unlock();
			front(selected);
		}
	}, [selected, navigation, cancel]);
	useLayoutEffect(() => {
		if (!selected || current !== selected || selected === fromWords.current || !host) return;
		const target = [...host.querySelectorAll<HTMLElement>("[data-note]")].find((el) => el.dataset.note === selected);
		if (!target) return;
		if (selected.startsWith("thread:")) {
			target.scrollIntoView?.({ block: "nearest" });
		} else if (navigation && selected === ofChange(navigation.id)) {
			// The compact card is in a portal. Its popover stays open across
			// steps, so initialFocus alone only handles the first one. A page
			// switch can also remount a stack after we have reached it.
			const card = activeCard.current;
			if (navigation === visited.current?.step && (visited.current.card === card || document.activeElement !== document.body)) return;
			target.scrollIntoView?.({ block: "nearest" });
			if (!card) return;
			visited.current = { step: navigation, card };
			if (!card.contains(document.activeElement))
				card.querySelector<HTMLElement>("[data-reveal-change],article button")?.focus({ preventScroll: true });
		}
	}, [selected, host, wide, current, navigation, groups]);
	useEffect(() => {
		if (!activeThread || notes.some((note) => note.id === ofThread(activeThread))) return;
		// Its file is being opened: the note has a place once the editor shows it.
		const thread = anchored && props.threads.find(({ item }) => item.id === activeThread && item.status === "open");
		if (thread && handle.notePlace?.(thread.item.anchor) === "elsewhere") return;
		onThread(null);
	}, [activeThread, anchored, handle, notes, onThread, props.threads]);
	const anchorOf = (group: (typeof visible)[number]): DocAnchor | undefined => {
		const item = group.item;
		if ("thread" in item) return item.thread.item.anchor;
		if ("change" in item) return item.change.anchor;
		if ("draft" in item) return item.draft.item.anchor;
		return undefined;
	};
	const highlight =
		active &&
		("thread" in active.item
			? "[data-doc-thread=" + JSON.stringify(active.item.thread.item.id) + "]"
			: "change" in active.item
				? ":is([data-doc-change=" +
					JSON.stringify(active.item.change.id) +
					"],[data-old-words=" +
					JSON.stringify(active.item.change.id) +
					"] [data-old])"
				: undefined);
	return (
		<>
			{highlight && (
				<style>
					{".doc-prose " +
						highlight +
						("thread" in active!.item
							? ".doc-mark-thread{background-color:var(--color-mark-wait-active);color:var(--color-ink)}"
							: "{background-color:var(--active-words);color:var(--active-ink)}")}
				</style>
			)}
			{!anchored &&
				host &&
				createPortal(
					<ul
						ref={root}
						tabIndex={-1}
						aria-label="Comments and changes"
						className={cn("text-ui outline-none", flow ? "flex flex-col gap-3" : "absolute inset-0")}
						data-document-notes={wide ? "beside" : "marks"}
						onKeyDown={(event) => {
							if (
								event.key !== "Escape" ||
								event.defaultPrevented ||
								isComposing(event) ||
								!event.currentTarget.contains(event.target as Node)
							)
								return;
							event.preventDefault();
							dismiss();
							handle.focus();
						}}
					>
						{visible.map((group) => {
							const { id, ids, item } = group;
							const count = ids.reduce((n, entry) => {
								const note = byId.get(entry)!;
								return n + ("change" in note && "edit" in note.change ? (note.change.edit.parts?.length ?? 1) : 1);
							}, 0);
							const wait = ids.some((entry) => {
								const n = byId.get(entry)!;
								if ("change" in n) return "edit" in n.change || !replacedByOwner(n.change.change);
								return "thread" in n && waitsForOwner(n.thread.item);
							});
							const unsent = ids.some((entry) => {
								const n = byId.get(entry)!;
								return "thread" in n && hasUnsent(n.thread.item);
							});
							const unposted = ids.some((entry) => drafts.current.has(entry));
							const Glyph = unposted ? DraftGlyph : "change" in item ? PenLine : unsent ? UnsentGlyph : MessageSquare;
							const label =
								"draft" in item
									? draftName(item.draft.item.draft) + " on “" + item.draft.item.anchor.quote + "”"
									: "change" in item
										? changeMarkLabel(item.change)
										: "thread" in item
											? "Comment by " +
												nameOf(item.thread.item.messages.at(-1)?.author ?? { kind: "owner" }) +
												" on " +
												(item.thread.item.anchor.kind === "slide" || !item.thread.item.anchor.quote
													? (rangeOfAnchor(item.thread.item.anchor) ??
														(item.thread.place?.state === "attached" ? item.thread.place.label : item.thread.item.anchor.label))
													: [rangeOfAnchor(item.thread.item.anchor), "“"].filter(Boolean).join(": ") +
														item.thread.item.anchor.quote +
														"”") +
												", " +
												item.thread.item.messages.length +
												(item.thread.item.messages.length === 1 ? " message" : " messages") +
												(item.thread.item.status === "resolved"
													? ", Resolved"
													: waitsForOwner(item.thread.item)
														? ", Waits for you"
														: hasUnsent(item.thread.item)
															? ""
															: ", Waits for an answer")
											: "Resolved comments";
							return (
								<li
									key={ids[0]}
									className={cn(!flow && "absolute inset-x-0")}
									data-top={group.top}
									data-note={id}
									style={flow && lock ? { height: lock.heights.get(id) } : undefined}
								>
									{wide || "resolved" in item ? (
										card(group)
									) : (
										<Pressable
											type="button"
											className={cn(
												"relative inline-flex h-6 items-center justify-center gap-0.5 rounded-sm border px-0.5 text-meta tnum max-sm:h-11 max-sm:px-1.5",
												wait ? "border-transparent bg-yellow-soft text-yellow" : "border-line bg-page text-muted",
												(unsent || unposted) && "border-dashed",
												open === group && "border-line-strong",
											)}
											data-note-mark={id}
											data-thread-mark={"thread" in item ? item.thread.item.id : undefined}
											data-change-mark={"change" in item ? item.change.id : undefined}
											aria-label={
												sanitize(label) +
												(ids.length > 1 ? ", " + ids.length + " cards" : "") +
												(unposted ? ", Not posted" : "") +
												(unsent ? ", Not sent" : "")
											}
											{...tip(sanitize(label) + (unposted ? " · Not posted" : ""))}
											data-unposted={unposted ? "" : undefined}
											aria-expanded={open === group}
											aria-controls={open === group ? popoverId : undefined}
											data-unsent={unsent ? "" : undefined}
											data-waiting={wait ? "true" : undefined}
											onPointerEnter={() => {
												if (!props.overlay && handle.noteSide !== "right") return;
												cancel();
												delay.current = setTimeout(() => onWord.current?.(id, true), 120);
											}}
											onPointerLeave={cancel}
											onClick={() =>
												open === group && (fromMark || (!props.overlay && handle.noteSide !== "right")) ? dismiss() : choose(id, true)
											}
										>
											{/* The selection bar can extend this anchor downwards without enlarging the button. */}
											{open === group && (handle.wordsHost || handle.noteArea) && (
												<span
													aria-hidden="true"
													className="pointer-events-none absolute -inset-x-px -top-px bottom-[var(--note-clearance,-1px)]"
													style={inset ? { transform: `translateX(-${inset}px)` } : undefined}
													data-note-anchor=""
												/>
											)}
											{count < 100 && <Glyph {...uiIcon(14)} />}
											{count}
										</Pressable>
									)}
									{wide && lastUnsent && ids.includes(ofThread(lastUnsent.id)) && (
										<div className="pt-2" data-batch-below="">
											{bar}
										</div>
									)}
								</li>
							);
						})}
					</ul>,
					host,
				)}
			{phone && open ? (
				<Sheet
					open
					onOpenChange={(next) => {
						if (!next) dismiss();
					}}
				>
					<SheetContent
						side="bottom"
						id={popoverId}
						aria-label={"change" in open.item ? "Change" : "Comment"}
						className="flex flex-col overflow-hidden border-t border-line bg-raised shadow-float"
						style={{ bottom: `${viewportInset.bottom}px`, maxHeight: `${viewportInset.maxHeight}px` }}
						data-phone-note-sheet=""
						data-thread-popover={"thread" in open.item ? "" : undefined}
						data-change-popover={"change" in open.item ? "" : undefined}
					>
						<div className="flex h-11 shrink-0 items-center justify-between border-b border-line pr-1.5 pl-4">
							<SheetTitle className="text-ui font-medium text-ink">{"change" in open.item ? "Change" : "Comment"}</SheetTitle>
							<IconButton
								type="button"
								label="Close"
								variant="ghost"
								onClick={dismiss}
								className="size-11 shrink-0 rounded-sm text-muted max-sm:size-11"
								data-close-note-sheet=""
							>
								<X {...uiIcon()} />
							</IconButton>
						</div>
						<div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
							{card(open)}
							{"thread" in open.item && hasUnsent(open.item.thread.item) && bar && <div className="px-2 py-2">{bar}</div>}
						</div>
					</SheetContent>
				</Sheet>
			) : (
				<Popover
					open={!!open}
					onOpenChange={(next, { event }) => {
						const insideNext = (node: EventTarget | null | undefined) => {
							const el = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
							return Boolean(el?.closest("[data-next-change]"));
						};
						const sourceMark = (node: EventTarget | null | undefined) => {
							const el = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
							return Boolean(anchored && el?.closest(".doc-mark-change, .doc-mark-thread"));
						};
						if (
							next ||
							!open ||
							insideNext(event.target) ||
							("relatedTarget" in event && insideNext(event.relatedTarget)) ||
							sourceMark(event.target) ||
							("relatedTarget" in event && sourceMark(event.relatedTarget)) ||
							(event.target instanceof Node &&
								(markOf(event.target) || mark(open.id)?.contains(event.target) || handle.wordsHost?.contains(event.target)))
						)
							return;
						dismiss();
					}}
				>
					{open &&
						(anchored ? (
							<AnchoredNotePopover
								key={open.id}
								handle={handle}
								anchor={anchorOf(open)}
								popoverId={popoverId}
								label={"change" in open.item ? "Change" : "Comment"}
								data={{ thread: "thread" in open.item, change: "change" in open.item }}
								onDismiss={dismiss}
							>
								{card(open)}
								{"thread" in open.item && hasUnsent(open.item.thread.item) && bar && <div className="px-2 py-2">{bar}</div>}
							</AnchoredNotePopover>
						) : (
							<PopoverContent
								id={popoverId}
								anchor={() => {
									const button = mark(open.id);
									return button?.querySelector<HTMLElement>("[data-note-anchor]") ?? button;
								}}
								collisionBoundary={handle.wordsHost?.closest("[data-document-canvas-area]") ?? undefined}
								side={handle.noteSide ?? (handle.wordsHost ? "top" : "bottom")}
								align={handle.noteSide === "right" ? "start" : "end"}
								className={cn(NOTE_POPOVER, handle.notePlace && AWAY_WITH_MARK)}
								aria-label={"change" in open.item ? "Change" : "Comment"}
								initialFocus={
									fromMark || (!!navigation && selected === open.id && selected === ofChange(navigation.id) && !fromWords.current)
								}
								finalFocus={fromMark ? returnFocusTo(() => mark(open.id)?.focus({ preventScroll: true })) : false}
								data-thread-popover={"thread" in open.item ? "" : undefined}
								data-change-popover={"change" in open.item ? "" : undefined}
							>
								{card(open)}
								{"thread" in open.item && hasUnsent(open.item.thread.item) && bar && <div className="px-2 py-2">{bar}</div>}
							</PopoverContent>
						))}
				</Popover>
			)}
		</>
	);
}
