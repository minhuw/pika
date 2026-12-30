import {
	type Box,
	caretAt,
	FONT_STACKS,
	fromLocal,
	glyphStyle,
	lineIndexAt,
	offsetInLine,
	type ParaAttrs,
	paragraphIndex,
	paragraphStart,
	type RunAttrs,
	selectionRects,
	type TextLayout,
	type TextStyle,
	type Theme,
} from "@pika/docs-canvas";
import { rangeEnd, rangeStart, type TextRange, TextSession, type TextState } from "@pika/docs-canvas/editor";
import type { DocumentSession } from "@pika/documents";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import { type StoreApi, useStore as useZustand } from "zustand";
import { Textarea } from "../../components/ui/textarea";
import { isComposing } from "../hooks";

export interface TextPlace {
	layout: TextLayout;
	/** Top left corner of the text area inside the element. */
	x: number;
	y: number;
}

/** The parts of a mode's view that the text field works with. */
export interface TextHost {
	readonly session: DocumentSession;
	readonly store: StoreApi<{ text: TextState | null; startRange: TextRange | "all" }>;
	readonly undo: Y.UndoManager;
	textSession: TextSession | null;
	/** The field that waits for the first key on a selected element, and has the focus of the canvas until then. */
	standby: HTMLElement | null;
	/** The range that a click has set. What was clicked is in view, so the canvas must not scroll for it. */
	clicked: TextRange | null;
	get(): { startRange: TextRange | "all" };
	set(patch: { text: TextState | null }): void;
	/** One step of undo, or with `join` a part of the one before. */
	run<T>(edit: () => T, join?: boolean): T;
	/** After committed input, inside its transaction. Never for an unfinished composition. */
	textWritten?(key: string, text: Y.Text): void;
	focus(): void;
	endEditing(): void;
	formatText(attrs: { [K in keyof RunAttrs]: RunAttrs[K] | null }): void;
	formatParagraph(attrs: { [K in keyof ParaAttrs]: ParaAttrs[K] | null }): void;
	textFormat(): { run: RunAttrs } | null;
}

export interface TextFieldProps {
	host: TextHost;
	/**
	 * The element is only selected. The field is there and has the focus already, with the caret behind the text, but shows
	 * nothing and leaves the keys to the canvas. An input method can begin only in a field that had the focus before.
	 */
	standby?: boolean;
	/** Something is written while on standby: the element is edited from now on, in this same field. */
	onWake?: () => void;
	/** Names the text. Another name starts a new session. */
	textKey: string;
	ytext: () => Y.Text;
	/** Where the element with the text is. */
	el: Box & { rot: number };
	place: TextPlace | null;
	style: TextStyle;
	theme: Theme;
	scale: number;
	/** Changes the colours of what is drawn, as the canvas does with the rest. */
	tint?: (color: string) => string;
	label: string;
	/** What Tab does. Without it, Tab changes the indent. */
	onTab?: (by: 1 | -1) => void;
	/** Keys that the text does not use. */
	onKeyDown: (event: React.KeyboardEvent) => void;
	/** Brings the caret into view. By default the canvas scrolls. */
	reveal?: (caret: Element) => void;
}

const MAC = typeof navigator !== "undefined" && /Mac|iP(hone|ad)/.test(navigator.platform);
/** Room to the right of the field's text for what is being typed. The field must never scroll by itself. */
const FIELD_ROOM = 2000;

let ruler: CanvasRenderingContext2D | undefined;
function nativeWidth(text: string, font: string): number {
	ruler ??= document.createElement("canvas").getContext("2d")!;
	ruler.font = font;
	return ruler.measureText(text).width;
}

/**
 * The caret, the selection, and the field that takes the keyboard.
 *
 * The field is invisible and holds the plain text, one line per paragraph. It is shifted so that its own caret lies on the
 * drawn one: the system opens the candidate window of an input method there, at every zoom and rotation.
 */
export function TextField({
	host,
	standby = false,
	onWake,
	textKey,
	ytext,
	el,
	place,
	style,
	theme,
	scale,
	tint,
	label,
	onTab,
	onKeyDown,
	reveal,
}: TextFieldProps) {
	const field = useRef<HTMLTextAreaElement>(null);
	const caretMark = useRef<SVGRectElement>(null);
	const spot = useRef<HTMLDivElement>(null);
	const goal = useRef<number | null>(null);
	const stored = useZustand(host.store, (value) => value.text);
	const [waiting, setWaiting] = useState<TextState | null>(null);
	const state = standby ? waiting : stored;
	const source = useRef(ytext);
	source.current = ytext;
	const waits = useRef(standby);
	const woken = useRef(onWake);
	woken.current = onWake;
	const own = useRef<TextSession | null>(null);

	useLayoutEffect(() => {
		const node = field.current!;
		void textKey;
		const text = source.current();
		const startRange = waits.current ? null : host.get().startRange;
		const wake = (): void => {
			if (!waits.current) return;
			waits.current = false;
			host.standby = null;
			host.textSession = session;
			host.undo.stopCapturing();
			host.set({ text: session.state });
			woken.current?.();
		};
		const onBeforeInput = (event: InputEvent): void => {
			// Letters only. What deletes or breaks a line is a matter of the canvas, also where the key was not known (229).
			if (waits.current && /^(delete|history|format|insertLineBreak|insertParagraph|insertFromDrop)/.test(event.inputType))
				event.preventDefault();
		};
		const onSelectionChange = (): void => {
			const { length } = node.value;
			if (waits.current && (node.selectionStart !== length || node.selectionEnd !== length)) node.setSelectionRange(length, length);
		};
		// Before the listeners of the session, which then finds the element being edited.
		node.addEventListener("compositionstart", wake);
		node.addEventListener("input", wake);
		node.addEventListener("beforeinput", onBeforeInput);
		node.ownerDocument.addEventListener("selectionchange", onSelectionChange);
		const session = new TextSession({
			text,
			field: node,
			write: (edit, composed) =>
				host.run(() => {
					edit();
					host.textWritten?.(textKey, text);
				}, !composed),
			isLocal: (origin) => origin === host.session.localOrigin || origin === host.undo,
			changed: () => (waits.current ? setWaiting(session.state) : host.set({ text: session.state })),
			// Without a range the caret is behind the text.
			...(startRange === null ? {} : { range: startRange === "all" ? { anchor: 0, head: Math.max(0, text.length - 1) } : startRange }),
		});
		own.current = session;
		if (waits.current) {
			setWaiting(session.state);
			host.standby = node;
			// Only from the canvas itself: an element can be selected while the focus is in the strip or in a panel.
			const { activeElement } = node.ownerDocument;
			if (activeElement && activeElement === node.closest("[role=application]")) node.focus({ preventScroll: true });
		} else {
			host.textSession = session;
			host.set({ text: session.state });
			host.undo.stopCapturing();
			node.focus({ preventScroll: true });
		}
		return () => {
			const focused = node.ownerDocument.activeElement === node;
			session.destroy();
			own.current = null;
			node.removeEventListener("compositionstart", wake);
			node.removeEventListener("input", wake);
			node.removeEventListener("beforeinput", onBeforeInput);
			node.ownerDocument.removeEventListener("selectionchange", onSelectionChange);
			if (host.standby === node) host.standby = null;
			if (host.textSession === session) {
				host.textSession = null;
				// The end of a composition reported a state once more.
				host.set({ text: null });
			}
			// The keyboard would be lost with the field.
			if (focused) host.focus();
			host.undo.stopCapturing();
		};
	}, [host, textKey]);
	useLayoutEffect(() => {
		const session = own.current;
		if (standby || !session || !waits.current) return;
		// Enter or a double click, and not a letter: the text that waited is edited as it was asked for.
		waits.current = false;
		host.standby = null;
		host.textSession = session;
		host.undo.stopCapturing();
		const { startRange } = host.get();
		session.select(startRange === "all" ? { anchor: 0, head: session.state.text.length } : startRange);
		host.set({ text: session.state });
		session.field.focus({ preventScroll: true });
	}, [host, standby]);

	const range = state?.range ?? { anchor: 0, head: 0 };
	const composing = state?.composing ?? null;
	const caret = place ? caretAt(place.layout, range.head) : null;
	// While composing the field stays where the composition began, as the candidate window should.
	const home = place && composing ? caretAt(place.layout, composing.from) : caret;
	const at = place && home ? fromLocal({ x: place.x + home.x, y: place.y + home.y }, el) : { x: 0, y: 0 };
	const ink = glyphStyle(style, {}, theme);
	const color = tint ? tint(ink.color) : ink.color;
	const fontSize = Math.max(1, ink.size * scale);
	const font = `${fontSize}px ${FONT_STACKS[ink.family]}`;
	const lineHeight = (home?.h ?? 20) * scale;
	const homeOffset = composing?.from ?? range.head;
	const text = state?.text ?? "";
	const rich = state?.rich;

	const paragraph = rich ? paragraphIndex(rich, homeOffset) : 0;
	const before = rich ? nativeWidth(text.slice(paragraphStart(rich, paragraph), homeOffset), font) : 0;

	const show = useRef(reveal);
	show.current = reveal;
	// Before the session is there the caret is not known, and must not be taken for one at the start of the text.
	const caretX = state && !standby ? caret?.x : undefined;
	const caretY = state && !standby ? caret?.y : undefined;
	useEffect(() => {
		if (caretX === undefined || caretY === undefined) return;
		const { clicked, textSession } = host;
		const now = textSession?.state.range;
		if (clicked && clicked.anchor === now?.anchor && clicked.head === now.head) return;
		host.clicked = null;
		// Keep the caret on screen while typing.
		const mark = caretMark.current ?? spot.current;
		if (!mark) return;
		if (show.current) show.current(mark);
		else mark.scrollIntoView?.({ block: "nearest", inline: "nearest" });
	}, [host, caretX, caretY]);

	const moveVertically = (event: React.KeyboardEvent, by: -1 | 1): void => {
		if (!place) return;
		const { layout } = place;
		const index = lineIndexAt(layout, range.head);
		goal.current ??= caretAt(layout, range.head).x;
		const line = layout.lines[index + by];
		const head = line ? offsetInLine(line, goal.current, layout.lines[index + by + 1]?.start === line.end) : by < 0 ? 0 : text.length;
		host.textSession?.select({ anchor: event.shiftKey ? range.anchor : head, head });
	};
	const moveToLineEdge = (event: React.KeyboardEvent, end: boolean): void => {
		if (!place) return;
		const { lines } = place.layout;
		const index = lineIndexAt(place.layout, range.head);
		const line = lines[index]!;
		const head = end ? (lines[index + 1]?.start === line.end ? Math.max(line.start, line.end - 1) : line.end) : line.start;
		host.textSession?.select({ anchor: event.shiftKey ? range.anchor : head, head });
	};

	const listKey = (event: React.KeyboardEvent): boolean => {
		if (!rich || range.anchor !== range.head) return false;
		const index = paragraphIndex(rich, range.head);
		const para = rich[index]!;
		const atStart = range.head === paragraphStart(rich, index);
		const listed = para.attrs.list ?? style.list;
		if (event.key === "Enter" && listed && para.runs.length === 0) {
			host.formatParagraph(para.attrs.indent ? { indent: para.attrs.indent - 1 || null } : { list: null });
			return true;
		}
		if (event.key === "Backspace" && atStart && !event.altKey && !event.metaKey && (para.attrs.list || para.attrs.indent)) {
			host.formatParagraph(para.attrs.indent ? { indent: para.attrs.indent - 1 || null } : { list: null });
			return true;
		}
		return false;
	};

	const handleKey = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
		if (standby || isComposing(event) || host.textSession?.composing) return;
		const command = MAC ? event.metaKey : event.ctrlKey;
		const { key } = event;
		if (key !== "ArrowUp" && key !== "ArrowDown") goal.current = null;
		const done = (): boolean => {
			if ((key === "ArrowUp" || key === "ArrowDown") && !command && !event.altKey)
				return (moveVertically(event, key === "ArrowUp" ? -1 : 1), true);
			if (key === "Home" || (MAC && command && key === "ArrowLeft")) return (moveToLineEdge(event, false), true);
			if (key === "End" || (MAC && command && key === "ArrowRight")) return (moveToLineEdge(event, true), true);
			if (key === "Escape") return (host.endEditing(), true);
			if (key === "Tab") {
				if (onTab) onTab(event.shiftKey ? -1 : 1);
				else if (rich) {
					const indent = (rich[paragraphIndex(rich, range.head)]!.attrs.indent ?? 0) + (event.shiftKey ? -1 : 1);
					host.formatParagraph({ indent: Math.max(0, Math.min(4, indent)) || null });
				}
				return true;
			}
			if (listKey(event)) return true;
			if (command && !event.altKey && !event.shiftKey && ["b", "i", "u"].includes(key.toLowerCase())) {
				const name = ({ b: "bold", i: "italic", u: "underline" } as const)[key.toLowerCase() as "b" | "i" | "u"];
				host.formatText({ [name]: host.textFormat()?.run[name] ? (name === "underline" ? null : false) : true });
				return true;
			}
			return false;
		};
		// What is not handled here goes on to the field, and to the app for its shortcuts. The canvas leaves such keys alone.
		if (done()) event.preventDefault();
		else onKeyDown(event);
	};

	const turned = `translate(${el.x} ${el.y}) rotate(${el.rot} ${el.w / 2} ${el.h / 2})`;
	return (
		<>
			{place && !standby && (
				<svg className="pointer-events-none absolute inset-0 size-full overflow-visible" aria-hidden="true">
					<g transform={`scale(${scale}) ${turned}`}>
						<g transform={`translate(${place.x} ${place.y})`}>
							{selectionRects(place.layout, rangeStart(range), rangeEnd(range)).map((rect) => (
								<rect
									key={`${rect.x}:${rect.y}`}
									x={rect.x}
									y={rect.y}
									width={rect.w}
									height={rect.h}
									className="fill-(--slide-select) opacity-25"
									data-slide-text-selection=""
								/>
							))}
							{composing &&
								selectionRects(place.layout, composing.from, composing.to).map((rect) => (
									<rect
										key={`${rect.x}:${rect.y}`}
										x={rect.x}
										y={rect.y + rect.h - 3 / scale}
										width={rect.w}
										height={1.5 / scale}
										fill={color}
										data-slide-composition=""
									/>
								))}
							{caret && range.anchor === range.head && (
								<rect
									key={range.head}
									ref={caretMark}
									x={caret.x - 0.75 / scale}
									y={caret.y}
									width={1.5 / scale}
									height={caret.h}
									fill={color}
									className="slide-caret"
									data-slide-caret=""
								/>
							)}
						</g>
					</g>
				</svg>
			)}
			{/* Clipped, and not scrollable: the field is much larger than the slide and must neither widen the canvas nor scroll it. */}
			<div
				ref={spot}
				className="pointer-events-none absolute w-0.5 overflow-clip opacity-0"
				style={{
					left: at.x * scale,
					top: at.y * scale,
					height: lineHeight,
					transform: el.rot === 0 ? undefined : `rotate(${el.rot}deg)`,
					transformOrigin: "0 0",
				}}
			>
				<Textarea
					ref={field}
					aria-label={label}
					spellCheck={false}
					autoComplete="off"
					className="absolute min-h-0 resize-none overflow-hidden border-0 bg-transparent p-0 whitespace-pre shadow-none outline-none focus:shadow-none"
					style={{
						font,
						letterSpacing: 0,
						// The ruler, a canvas, puts no space between Chinese and Latin letters, whatever the page says.
						textAutospace: "no-autospace",
						lineHeight: `${lineHeight}px`,
						left: -before,
						top: -paragraph * lineHeight,
						width: before + FIELD_ROOM,
						height: (rich?.length ?? 1) * lineHeight,
					}}
					onKeyDown={handleKey}
					data-slide-text-field=""
					data-standby={standby ? "" : undefined}
				/>
			</div>
		</>
	);
}
