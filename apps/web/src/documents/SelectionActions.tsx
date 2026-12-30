/** What floats at the selection: the two actions on it, and the field for a new comment. */
import type { DocAnchor } from "@pika/documents";
import { rangeOfAnchor } from "@pika/documents/table";
import { MessageSquarePlus, Sparkles } from "lucide-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";
import { uiIcon } from "../components/icons";
import { cn } from "../components/ui";
import { Button } from "../components/ui/button";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { DraftCommentField } from "./DraftNote";
import type { Draft, DraftBook } from "./drafts";
import { MARGIN } from "./floating";
import { isComposing } from "./hooks";
import type { ModeSelection } from "./mode";
import { useSteadyPlace } from "./useSteadyPlace";

const AREA = "[data-document-canvas-area]";
// Include the clickable dots, not the selection-sized frames around the
// shapes. Text and source editors have their own margin inside the canvas.
const CANVAS_BARS = ".surface-popover, [data-mark], [data-slide-mark] > span, [data-diagram-mark] > button, [data-document-notes]";

/**
 * Keeps its children beside the place `rect` answers (`placeFloating`), and hides them while the place
 * is off screen. Read again on scroll, on resize, and whenever `revision` changes. Hidden by opacity: a field inside
 * must be able to take the focus before it is placed, and to keep it while its place is scrolled away.
 */
function Floating({
	rect,
	keep,
	of,
	revision,
	width,
	children,
	label,
	className = "rounded-sm",
}: {
	rect: () => DOMRect | null;
	/** What it leaves free besides the bars of the canvas, and the name of the selection for which it keeps its side. */
	keep?: (() => DOMRect[]) | undefined;
	of?: string;
	revision: number;
	width?: number;
	children: ReactNode;
	label: string;
	className?: string;
}) {
	const placeFloating = useSteadyPlace(keep, of);
	const ref = useRef<HTMLDivElement>(null);
	const extended = useRef<HTMLElement | null>(null);
	const passThrough = useRef(false);
	const observed = useRef<{ observer: ResizeObserver; card?: HTMLElement | null } | null>(null);
	const place = useCallback(() => {
		const node = ref.current;
		if (!node) return;
		const at = rect();
		const host = node.closest(AREA);
		// The outer area includes the separate column of cards or marks.
		// It is never spare room, even when the selection fills the slide.
		const editor = host?.querySelector("[data-document-canvas]");
		const bounds = (editor ?? host)?.getBoundingClientRect();
		// Keep floating controls out of the path of future edge marks too.
		// This clearance affects only the bar, never the canvas or Fit.
		const edge = Number(host?.getAttribute("data-note-edge") ?? 0);
		const area = bounds && edge ? new DOMRect(bounds.left, bounds.top, Math.max(0, bounds.width - edge), bounds.height) : bounds;
		const visible = Boolean(at && (!area || (at.bottom >= area.top && at.top <= area.bottom)));
		node.style.opacity = visible ? "1" : "0";
		node.style.pointerEvents = visible ? "auto" : "none";
		node.inert = !visible && !node.contains(document.activeElement);
		if (!visible) extended.current?.style.removeProperty("bottom");
		if (!at) return;
		if (area) node.style.maxWidth = `${Math.max(0, area.width - 2 * MARGIN)}px`;
		const canvas = area ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
		const bottom = Math.min(canvas.bottom, window.innerHeight);
		const avoid = [...(editor?.querySelectorAll(CANVAS_BARS) ?? [])].map((bar) => bar.getBoundingClientRect());
		// The open margin card is in a portal outside this canvas. Its mark
		// identifies the card for this document, even in a stack.
		const mark = host?.querySelector<HTMLElement>("[data-note-mark][aria-controls]");
		const id = mark?.getAttribute("aria-controls");
		const card = id ? node.ownerDocument.getElementById(id) : null;
		// The card lives outside the observed canvas and can grow when
		// a reply opens or the owner turns to another card in a stack.
		const active = observed.current;
		if (active && active.card !== card) {
			if (active.card) active.observer.unobserve(active.card);
			if (card) active.observer.observe(card);
			active.card = card;
		}
		const anchor = mark?.querySelector<HTMLElement>("[data-note-anchor]") ?? null;
		const locked = card?.matches(":hover, :focus-within");
		// A first-line text card can move below the bar. All other open
		// cards have priority over slide elements and canvas controls.
		const fixedCard = card && (!anchor || locked || card.dataset.side === "top");
		const box = node.getBoundingClientRect();
		const { left, top, blocked } = placeFloating({
			at,
			box,
			area: new DOMRect(canvas.left, canvas.top, canvas.width, bottom - canvas.top),
			card: fixedCard ? card.getBoundingClientRect() : undefined,
			avoid,
		});
		// Near the top of the page both surfaces must sit below the words.
		// Extend just the positioning anchor to the far edge of the toolbar.
		// Its top stays fixed, so a card with room above remains there.
		if (extended.current !== anchor) extended.current?.style.removeProperty("bottom");
		extended.current = anchor;
		if (anchor && mark && !locked) {
			const edge = mark.getBoundingClientRect().bottom;
			const gap = top + box.height - edge;
			// Account for the button border and the 4px gap the popover adds.
			if (visible && !node.classList.contains("invisible") && gap > 0 && top <= edge + (card?.offsetHeight ?? box.height)) {
				anchor.style.bottom = -(gap + mark.clientTop + MARGIN - 4) + "px";
			} else anchor.style.removeProperty("bottom");
		}
		node.style.left = `${left}px`;
		node.style.top = `${top}px`;
		// If a crowded slide affords no free position, don't swallow a
		// double click on an element underneath. Leave unobstructed buttons
		// interactive and the whole toolbar reachable from the keyboard.
		const blockedBar = visible && of !== undefined && blocked;
		if (blockedBar || passThrough.current) {
			if (blockedBar) node.style.pointerEvents = "none";
			const controls = [...node.querySelectorAll<HTMLElement>("button")];
			const clear =
				blockedBar &&
				controls.map((control) => {
					const r = control.getBoundingClientRect();
					return !blockedBar.some((b) => r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top);
				});
			for (const [i, control] of controls.entries()) control.style.pointerEvents = clear && clear[i] ? "auto" : "";
			passThrough.current = !!blockedBar;
		}
	}, [rect, of, placeFloating]);
	useLayoutEffect(() => {
		void revision;
		void className; // Escape hides the toolbar without changing the selection.
		place();
	}, [place, revision, className]);
	useLayoutEffect(() => {
		return () => {
			extended.current?.style.removeProperty("bottom");
		};
	}, []);
	useEffect(() => {
		let frame = 0;
		const later = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(place);
		};
		const observer = new ResizeObserver(later);
		observed.current = { observer };
		const area = ref.current?.closest(AREA);
		if (ref.current) observer.observe(ref.current);
		// A side panel that opens or closes moves the text without a window resize.
		if (area) observer.observe(area);
		const editor = area?.querySelector("[data-document-canvas]");
		if (editor) observer.observe(editor);
		// So does a bar of the mode that comes or goes.
		const bars = new MutationObserver(later);
		if (area) bars.observe(area, { childList: true, subtree: true, attributeFilter: ["aria-controls", "data-note-edge"] });
		// A held side may cease to be the best place at the end of a drag.
		if (keep) {
			window.addEventListener("pointerup", later, true);
			window.addEventListener("pointercancel", later, true);
		}
		window.addEventListener("scroll", later, true);
		window.addEventListener("resize", later);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
			observed.current = null;
			bars.disconnect();
			window.removeEventListener("pointerup", later, true);
			window.removeEventListener("pointercancel", later, true);
			window.removeEventListener("scroll", later, true);
			window.removeEventListener("resize", later);
		};
	}, [keep, place]);
	return (
		<div
			ref={ref}
			role="group"
			aria-label={label}
			style={{ width, opacity: 0 }}
			className={cn("fixed z-30 border border-menu-line bg-float text-ink shadow-float", className)}
			data-document-floating=""
		>
			{children}
		</div>
	);
}

export function SelectionActions({
	selection,
	revision,
	canComment,
	onComment,
	onAsk,
	tools,
	onLeave,
}: {
	selection: ModeSelection;
	revision: number;
	canComment: boolean;
	onComment: () => void;
	onAsk: () => void;
	/** Controls of the mode, before the two actions. An element with `data-selection-tools` in it makes the bar a toolbar. */
	tools?: ReactNode;
	/** Escape in the toolbar: back to the canvas. */
	onLeave?: () => void;
}) {
	const row = useRef<HTMLDivElement>(null);
	const place = JSON.stringify(selection.anchor.data);
	/** The place whose bar was sent away with Escape. */
	const [dismissed, setDismissed] = useState<string>();
	const hidden = dismissed === place;
	useToolbarKeys(row, hidden, (hide) => setDismissed(hide ? place : undefined));
	return (
		<Floating
			rect={selection.rect}
			keep={selection.avoid}
			of={place}
			revision={revision}
			label="Selection"
			className={cn(tools ? "rounded-md has-data-[selection-tools=busy]:invisible" : "rounded-sm", hidden && "invisible")}
		>
			{/* A press must not take the focus, and with it the selection, from the canvas. */}
			<div
				ref={row}
				className={tools ? "flex flex-wrap items-center gap-0.5 p-1" : "flex p-0.5"}
				onMouseDown={(event) => event.preventDefault()}
				onKeyDown={(event) => tools && moveInToolbar(event, onLeave)}
			>
				{tools}
				{canComment && (
					<Button
						type="button"
						variant="ghost"
						onClick={onComment}
						data-comment-selection=""
						{...tip("Comment on the selection", "doc.comment")}
					>
						<MessageSquarePlus {...uiIcon()} />
						Comment
					</Button>
				)}
				<Button
					type="button"
					variant="ghost"
					onClick={onAsk}
					data-ask-selection=""
					{...tip("Ask the agent to change it", "chat.addSelection")}
				>
					<Sparkles {...uiIcon()} />
					Request change
				</Button>
			</div>
		</Floating>
	);
}

const controlsOf = (row: HTMLElement) => [...row.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];

function moveInToolbar(event: ReactKeyboardEvent<HTMLDivElement>, onLeave?: () => void): void {
	// A menu opened from the bar is its child in React only.
	if (event.defaultPrevented || isComposing(event) || !event.currentTarget.contains(event.target as Node)) return;
	const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
	if (step) {
		const controls = controlsOf(event.currentTarget);
		const at = controls.indexOf(document.activeElement as HTMLButtonElement);
		controls[(at + step + controls.length) % controls.length]?.focus();
	} else if (event.key === "Escape") onLeave?.();
	else return;
	event.preventDefault();
	event.stopPropagation();
}

/** From the canvas: Alt+F10 goes into the toolbar, as in other editors, and Escape sends it away until something else is selected. */
function useToolbarKeys(row: RefObject<HTMLDivElement | null>, hidden: boolean, hide: (on: boolean) => void): void {
	const latest = useRef({ hidden, hide });
	useEffect(() => {
		latest.current = { hidden, hide };
	});
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			const bar = row.current;
			if (!bar?.querySelector("[data-selection-tools]") || event.isComposing || event.keyCode === 229) return;
			const target = event.target as Element;
			if (!target.closest("[data-document-canvas]")) return;
			const plain = !event.shiftKey && !event.metaKey && !event.ctrlKey;
			if (event.key === "F10" && event.altKey && plain) {
				flushSync(() => latest.current.hide(false));
				controlsOf(bar)[0]?.focus();
			} else if (event.key === "Escape" && !event.altKey && plain && !latest.current.hidden) latest.current.hide(true);
			else return;
			event.preventDefault();
			event.stopPropagation();
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [row]);
}

/** A comment being written; its place was taken when it was started, and stays whatever is selected since. */
export interface CommentDraft {
	anchor: DocAnchor;
	label: string;
	quote: string;
	rect: () => DOMRect | null;
}

const COMMENT_WORDS = { title: "New comment", placeholder: "Add a comment…", submit: "Comment" };

/** The field beside the place it is about. */
export function AtPlace({
	draft,
	revision,
	title,
	children,
}: {
	draft: CommentDraft;
	revision: number;
	title: string;
	children: ReactNode;
}) {
	return (
		<Floating rect={draft.rect} revision={revision} width={280} label={title}>
			<div className="p-2" data-new-comment="">
				<p className={cn("mb-1.5 text-meta text-subtle", rangeOfAnchor(draft.anchor) === undefined ? "truncate" : "break-words")}>
					{sanitize(draft.label)}
				</p>
				{children}
			</div>
		</Floating>
	);
}
/** For a field in a document that the server closed. */
export const CLOSED = { blocked: "This document no longer takes comments." };

/** A new comment on a document, whose text is kept on this device until it is posted. */
export function NewDocumentComment({
	draft,
	revision,
	drafts,
	known,
	readOnly,
	onPost,
	onCancel,
}: {
	draft: CommentDraft;
	revision: number;
	drafts: DraftBook;
	/** What was written here before; read once. */
	known: Draft | undefined;
	/** The document was closed by the server meanwhile: what was written stays to be copied. */
	readOnly: boolean;
	onPost: (draft: Draft, write: { id: string; replaces?: string }) => void;
	onCancel: () => void;
}) {
	return (
		<AtPlace draft={draft} revision={revision} title={COMMENT_WORDS.title}>
			<DraftCommentField
				drafts={drafts}
				target={{ kind: "new", anchor: draft.anchor }}
				known={known}
				label={COMMENT_WORDS.title}
				placeholder={COMMENT_WORDS.placeholder}
				submitLabel={COMMENT_WORDS.submit}
				autoFocus
				{...(readOnly ? CLOSED : {})}
				onPost={onPost}
				onCancel={onCancel}
			/>
		</AtPlace>
	);
}
