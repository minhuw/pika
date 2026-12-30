/**
 * The frame of a strip of pictures at the left of a canvas, such as the slides of a deck: a head, a list that scrolls,
 * and a foot that stays. It can be a narrow column instead, with the place in the document and the way back.
 *
 * What makes it narrow, and what the button does:
 * - The owner's choice, per type of document and on this device. The button always writes it: "Hide" hides the strip until
 *   "Show" is pressed, "Show" shows it, whatever the agent does.
 * - The docked agent, in a window in which there is no room for both. The strip folds while the agent is there. This writes
 *   nothing, so the strip is back when the agent goes. "Show" pressed beside the agent also ends the fold until the agent is
 *   closed; an agent that only gives way to a side panel is not closed.
 */
import { ChevronsLeft, ChevronsRight } from "lucide-react";
import { createContext, type ReactNode, type RefObject, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { cn } from "../../components/ui";
import { useMediaQuery } from "../../lib/hooks";
import { usePhoneBack, usePhoneViewport } from "../../lib/phone";
import { readLocal, writeLocal } from "../../lib/storage";
import { tip } from "../../nodes/chrome/Tooltips";
import { isComposing } from "../hooks";
import { SIDEBAR_NARROW_PX, SIDEBAR_WIDE_PX } from "../../nodes/layout";
import type { ModeShell } from "../mode";

const MAC = typeof navigator !== "undefined" && /Mac|iP(hone|ad)/.test(navigator.platform);

/** `wide` in a window in which the sidebar is wide too. */
const STRIP_WIDTH = { wide: 176, narrow: 128 } as const;
/** The least width of the narrow column. */
const COLUMN_PX = 37;

/**
 * One picture of the strip. The current one has the ring in ink; the others that are chosen with it have a quieter one. The
 * ring stands off by a pixel, or it would vanish around a white picture in the dark theme: leave 3 px around the picture.
 */
export const pictureClass = ({ current, chosen = current }: { current: boolean; chosen?: boolean }): string =>
	cn(
		"overflow-hidden rounded-xs border border-line-strong",
		chosen && "outline-2 outline-offset-1",
		chosen && (current ? "outline-ink" : "outline-subtle"),
	);

/** "2 comments, 1 change waits for you": what there is on one page, whose id the anchors have as `key`. Empty for nothing. */
export function markWords({ threads, changes }: Pick<ModeShell, "threads" | "changes">, key: "slide" | "page", id: string): string {
	// A change has a mark for each of its places.
	const count = (marks: ModeShell["threads"] | ModeShell["changes"]) =>
		new Set(marks.filter((mark) => (mark.anchor.data as Record<string, unknown>)[key] === id).map((mark) => mark.id)).size;
	const [comments, waiting, proposals] = [
		count(threads),
		count(changes.filter((m) => !m.proposed)),
		count(changes.filter((m) => m.proposed)),
	];
	return [
		comments > 0 && (comments === 1 ? "1 comment" : `${comments} comments`),
		proposals > 0 && (proposals === 1 ? "1 proposal waits for you" : proposals + " proposals wait for you"),
		waiting > 0 && (waiting === 1 ? "1 change waits for you" : `${waiting} changes wait for you`),
	]
		.filter(Boolean)
		.join(", ");
}

/** One dot for all of `markWords`: two of the same colour would say nothing. */
export function StripDot({ words }: { words: string }) {
	if (!words) return null;
	return (
		<span role="img" aria-label={words} className="-m-1 shrink-0 p-1" {...tip(words)} data-strip-dot="">
			<span className="block size-1.5 rounded-full bg-yellow-glyph" />
		</span>
	);
}

/** The strip may be wide only because the dock gave way to a panel. Budget
 * its folded width when deciding whether the dock can come back. */
export function useStripBeside(agentOpen: boolean) {
	const narrow = useMediaQuery(`(max-width: ${SIDEBAR_NARROW_PX}px)`);
	const [unfolded, setUnfolded] = useState(false);
	if (unfolded && !agentOpen) setUnfolded(false);
	const foldedWidth = agentOpen && narrow && !unfolded ? COLUMN_PX : undefined;
	return useMemo(() => ({ agentOpen, foldedWidth, setUnfolded }), [agentOpen, foldedWidth]);
}

export const StripBeside = createContext({
	agentOpen: false,
	fold: false,
	setUnfolded: (_value: boolean) => {},
});

const StripOverlayClose = createContext<(() => void) | null>(null);
/** Returns a function that closes the phone strip overlay, or null outside it. */
export const useClosePhoneStrip = (): (() => void) | null => useContext(StripOverlayClose);

const WORKPLACE = "[data-document-canvas-area], [data-document-strip]";
/** After a pointer was released, so that the second click of two still meets what the first one did. */
const QUIET_MS = 500;

/** Whether the owner drags something in the canvas or the strip, or has the caret in a text there: nothing may move now. */
function useAtWork(frame: RefObject<HTMLElement | null>): boolean {
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		const row = frame.current?.closest("[data-document-strip]")?.parentElement;
		if (!row) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let held = false;
		let quietAt = 0;
		const inPlace = (node: EventTarget | null) => node instanceof Element && row.contains(node) && node.closest(WORKPLACE) !== null;
		const atWork = () => {
			const at = document.activeElement;
			return held || (inPlace(at) && (at!.matches("input, textarea:not([data-standby])") || (at as HTMLElement).isContentEditable));
		};
		const look = () => {
			clearTimeout(timer);
			if (atWork()) setBusy(true);
			// Not at once: between two fields the focus is nowhere.
			else timer = setTimeout(() => setBusy(atWork()), Math.max(0, quietAt - Date.now()));
		};
		const release = () => {
			if (!held) return;
			held = false;
			quietAt = Date.now() + QUIET_MS;
			look();
		};
		const onDown = (event: Event) => {
			held = inPlace(event.target);
			look();
		};
		const listeners = {
			pointerdown: onDown,
			pointerup: release,
			pointercancel: release,
			focusin: look,
			focusout: look,
			// Writing can begin in a field that had the focus before.
			compositionstart: look,
			input: look,
		};
		for (const [type, listener] of Object.entries(listeners)) window.addEventListener(type, listener, true);
		return () => {
			clearTimeout(timer);
			for (const [type, listener] of Object.entries(listeners)) window.removeEventListener(type, listener, true);
		};
	}, [frame]);
	return busy;
}

/** Says when the focus goes away with what it was in. */
function Contents({ frame, onLost, children }: { frame: RefObject<HTMLElement | null>; onLost: () => void; children: ReactNode }) {
	const lost = useRef(onLost);
	useLayoutEffect(() => {
		lost.current = onLost;
	});
	useLayoutEffect(
		() => () => {
			// Read only now: the frame gets its element after this effect ran.
			if (frame.current?.contains(document.activeElement)) lost.current();
		},
		[frame],
	);
	return children;
}

/** `children` is mounted only while the strip is shown. `place` is the page that is open, counted from 1. */
export function StripFrame({
	type,
	label,
	place,
	foot,
	history,
	children,
}: {
	type: string;
	label: string;
	place: { at: number; of: number };
	foot?: ReactNode;
	/** Undo and redo for their keys, wherever in the strip the focus is. Left out where nothing can be edited. */
	history?: { undo(): unknown; redo(): unknown };
	children: ReactNode;
}) {
	const key = `pika.documents.strip.${type}`;
	const { agentOpen, fold, setUnfolded } = useContext(StripBeside);
	const phone = usePhoneViewport();
	const wide = useMediaQuery(`(min-width: ${SIDEBAR_WIDE_PX}px)`);
	const frame = useRef<HTMLElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	const [chosen, setChosen] = useState(() => readLocal(key) !== "hidden");
	const [phoneOpen, setPhoneOpen] = useState(false);
	const wanted = chosen && !fold;
	const [desktopOpen, setDesktopOpen] = useState(wanted);
	const busy = useAtWork(frame);
	if (!phone && !busy && desktopOpen !== wanted) setDesktopOpen(wanted);
	usePhoneBack(phone && phoneOpen, () => setPhoneOpen(false));
	const open = phone ? phoneOpen : desktopOpen;
	const name = `${open ? "Hide" : "Show"} ${label.toLowerCase()}`;
	const toggle = () => {
		if (phone) {
			setPhoneOpen((current) => !current);
			return;
		}
		writeLocal(key, desktopOpen ? "hidden" : "shown");
		setChosen(!desktopOpen);
		setUnfolded(!desktopOpen && agentOpen);
		setDesktopOpen(!desktopOpen);
	};
	const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
		// The list can have dealt with the key already, a field undoes its own words, and a menu is not in here.
		const { target, currentTarget } = event;
		if (!history || event.defaultPrevented || isComposing(event) || event.altKey || !currentTarget.contains(target as Node)) return;
		if (!(MAC ? event.metaKey : event.ctrlKey) || (target as Element).matches("input, textarea")) return;
		const key = event.key.toLowerCase();
		if (key !== "z" && (key !== "y" || MAC)) return;
		event.preventDefault();
		if (key === "y" || event.shiftKey) history.redo();
		else history.undo();
	};
	if (phone) {
		const toggleButton = (
			<button
				ref={button}
				type="button"
				aria-expanded={open}
				aria-label={name}
				onMouseDown={(event) => event.preventDefault()}
				onClick={toggle}
				className="flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-sm px-2.5 text-ui text-ink ws-ghost"
				{...tip(name)}
				data-toggle-strip=""
			>
				{open ? <ChevronsLeft {...uiIcon()} /> : <ChevronsRight {...uiIcon()} />}
				<span>{label}</span>
				{!open && place.at > 0 && place.of > 0 && (
					<span className="text-meta text-subtle tnum" data-strip-place="">
						{place.at}/{place.of}
					</span>
				)}
			</button>
		);
		if (!open) {
			return (
				<section
					ref={frame}
					aria-label={label}
					className="flex h-11 shrink-0 items-center border-b border-line bg-page px-1 select-none"
					data-strip="hidden"
				>
					{toggleButton}
				</section>
			);
		}
		return (
			<section
				ref={frame}
				aria-label={label}
				onKeyDown={onKeyDown}
				className="fixed inset-0 z-50 flex min-h-0 w-full flex-col bg-page select-none"
				data-strip="shown"
			>
				<div className="flex h-11 shrink-0 items-center border-b border-line px-1">
					{toggleButton}
					{place.at > 0 && place.of > 0 && (
						<span className="ml-auto pr-2.5 text-meta text-subtle tnum" data-strip-place="">
							{place.at}/{place.of}
						</span>
					)}
				</div>
				<StripOverlayClose.Provider value={() => setPhoneOpen(false)}>
					<Contents frame={frame} onLost={() => button.current?.focus()}>
						{children}
						{foot && <div className="flex shrink-0 gap-px border-t border-line p-1">{foot}</div>}
					</Contents>
				</StripOverlayClose.Provider>
			</section>
		);
	}
	return (
		<section
			ref={frame}
			aria-label={label}
			onKeyDown={onKeyDown}
			className="flex min-h-0 min-w-0 flex-col border-r border-line bg-page select-none"
			style={{ width: open ? STRIP_WIDTH[wide ? "wide" : "narrow"] : COLUMN_PX }}
			data-strip={open ? "shown" : chosen ? "folded" : "hidden"}
		>
			<div className="flex shrink-0 items-center p-1">
				{open && <h2 className="min-w-0 flex-1 truncate pl-2 text-meta text-subtle">{label}</h2>}
				<button
					ref={button}
					type="button"
					aria-expanded={open}
					aria-label={name}
					onMouseDown={(event) => event.preventDefault()}
					onClick={toggle}
					className={cn("flex min-h-7 w-7 shrink-0 flex-col items-center justify-center gap-1.5 rounded-sm ws-ghost", !open && "py-1.5")}
					{...tip(name)}
					data-toggle-strip=""
				>
					{open ? <ChevronsLeft {...uiIcon()} /> : <ChevronsRight {...uiIcon()} />}
					{!open && <span className="text-meta [writing-mode:vertical-rl]">{label}</span>}
				</button>
			</div>
			{!open && place.at > 0 && place.of > 0 && (
				<p className="text-center text-meta text-subtle tnum" data-strip-place="">
					<span aria-hidden="true">
						{place.at}/<wbr />
						{place.of}
					</span>
					<span className="sr-only">{`${label}: ${place.at} of ${place.of}`}</span>
				</p>
			)}
			{open && (
				<Contents frame={frame} onLost={() => button.current?.focus()}>
					{children}
					{foot && <div className="flex shrink-0 gap-px border-t border-line p-1">{foot}</div>}
				</Contents>
			)}
		</section>
	);
}
