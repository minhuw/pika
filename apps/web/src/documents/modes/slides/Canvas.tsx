import { angleAt, marqueeBox, moveGesture, resizeGesture, rotateGesture, straighten } from "@pika/docs-canvas/editor";
import {
	bounds,
	elementAnchor,
	type LineElement,
	layoutElementText,
	layoutTable,
	leavesOf,
	linePoints,
	offsetAt,
	SIDES,
	type Slide,
	type SlideElement,
	selectionRects,
	sidePoint,
	slideAnchor,
	type TextAnchorData,
	textAnchor,
	textAt,
	unionBounds,
} from "@pika/docs-slides";
import type { DocAnchor } from "@pika/documents";
import { resolveTextRange } from "@pika/documents";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore as useZustand } from "zustand";
import { Pressable } from "../../../components/ui/pressable";
import { ProposedMarks } from "../../canvas/ProposedMarks";
import { TypedAway } from "../../canvas/typedAway";
import { useCanvasClipboard } from "../../canvas/useClipboard";
import { useStandby } from "../../canvas/useStandby";
import type { ChangeMark, ModeProps, ModeSelection, ThreadMark } from "../../mode";
import { ChartData } from "./ChartData";
import { FormatBar } from "./FormatBar";
import { type Box, fromLocal, HANDLES, type Handle, handlePoint, hits, overlaps, type Point, toLocal } from "./geometry";
import { NotesStrip } from "./Notes";
import { Present } from "./Present";
import { ShellReport } from "./report";
import { Scene } from "./Scene";
import { slideNumbers } from "./slideNumbers";
import { cellBox, TextLayer, textPlace } from "./TextLayer";
import { rangeEnd, rangeStart } from "./text-session";
import { changesOf, type SlidesView, shownSlide, viewOf } from "./view";
import { ZoomControl } from "./ZoomControl";

const MAC = /Mac|iP(hone|ad)/.test(navigator.platform);
/** Above and below the slide: the format bar has its place there. */
const PADDING = 48;
/** What is not slide: the padding and the border on both sides. */
const ROOM = 2 * PADDING + 2;
/** Left and right of the slide, in a canvas narrower than `NARROW_PX` and in others. */
const SIDE = { narrow: 24, wide: PADDING } as const;
const NARROW_PX = 700;
/** From the edge of an element to the middle of its rotation handle. In the narrow margin the usual one would be cut. */
const TURNER_PX = { narrow: 18, wide: 22 } as const;
/** Beside a side panel the slide keeps about 510 px of this. */
const CANVAS_MIN_PX = 560;
const SNAP_PX = 6;
const REACH_PX = 6;
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4];

/** The outermost group an element is in, or the one below the group the owner went into. */
function rootOf(slide: Slide, id: string, inside: string | null): string {
	const byId = new Map(slide.elements.map((el) => [el.id, el]));
	let at = byId.get(id)!;
	while (at.parent !== null && at.parent !== inside) at = byId.get(at.parent)!;
	return at.id;
}

function elementAt(slide: Slide, point: Point, reach: number): SlideElement | undefined {
	return slide.elements.findLast((el) => el.type !== "group" && hits(el, point, el.type === "line" ? linePoints(el) : null, reach));
}

type Drag =
	| { kind: "move"; start: Point; ids: string[]; moved: boolean; click: string | null; copy: boolean }
	| { kind: "marquee"; start: Point; keep: string[] }
	| { kind: "resize"; start: Point; handle: Handle; box: Box & { rot: number }; leaves: SlideElement[] }
	| { kind: "rotate"; box: Box; from: number; leaves: SlideElement[] }
	| { kind: "end"; id: string; end: 1 | 2 }
	| { kind: "column"; id: string; index: number; start: Point; table: SlideElement; widths: number[] }
	| { kind: "text" };

export function Canvas({ session, shell }: ModeProps) {
	const view = viewOf(session);
	const deck = useZustand(view.store, (state) => state.deck);
	const presenting = useZustand(view.store, (state) => state.presenting);
	const { setPresenting } = shell;
	useEffect(() => {
		setPresenting(!!presenting);
		return () => {
			if (typeof presenting === "object") presenting.temporary?.close();
			if (presenting) setPresenting(false);
		};
	}, [presenting, setPresenting]);
	if (!deck) return <p className="p-8 text-[13px] text-muted">Loading the slides…</p>;
	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			<Stage view={view} shell={shell} />
			<NotesStrip view={view} readOnly={shell.readOnly} changes={shell.changes} />
			{presenting && <Present view={presenting === true ? view : presenting.view} owner={view} />}
		</div>
	);
}

/** Elements, each with all of its words, which can go past its box. Of a table the text of one cell is enough: its rows grow. */
function boxesWithWords(slide: Slide, ids: readonly string[], theme: Parameters<typeof layoutTable>[1], cell?: string): Box[] {
	return slide.elements.flatMap((el) => {
		if (!ids.includes(el.id)) return [];
		const place = textPlace(el, cell, theme);
		const lines = place?.layout.lines ?? [];
		const rects = place && lines.length > 0 ? selectionRects(place.layout, 0, lines.at(-1)!.end) : [];
		if (!place || rects.length === 0) return [bounds(el)];
		const box = unionBounds(rects);
		const centre = fromLocal({ x: place.x + box.x + box.w / 2, y: place.y + box.y + box.h / 2 }, el);
		return [bounds(el), bounds({ x: centre.x - box.w / 2, y: centre.y - box.h / 2, w: box.w, h: box.h, rot: el.rot })];
	});
}

/** Small boxes along a line. The one box around it would claim the whole area that it crosses. */
function alongLine(line: LineElement): Box[] {
	const points = linePoints(line);
	return points.slice(1).flatMap(([x, y], i) => {
		const [fromX, fromY] = points[i]!;
		const steps = Math.max(1, Math.ceil(Math.hypot(x - fromX, y - fromY) / 16));
		return Array.from({ length: steps + 1 }, (_, step) => ({
			x: fromX + ((x - fromX) * step) / steps - 8,
			y: fromY + ((y - fromY) * step) / steps - 8,
			w: 16,
			h: 16,
			rot: 0,
		}));
	});
}

function Stage({ view, shell }: { view: SlidesView; shell: ModeProps["shell"] }) {
	const state = useZustand(view.store);
	const { deck, slideId, selected, editing, preview, guides, zoom, scale, margin, text } = state;
	const size = deck!.size;
	const slide = deck!.slides.find((entry) => entry.id === slideId);
	const numbers = slideNumbers(deck!.slides, shell);
	const shown = useMemo(() => (slide ? shownSlide(slide, { preview, editing, text }) : undefined), [slide, preview, editing, text]);
	const scroller = useRef<HTMLDivElement>(null);
	const stage = useRef<HTMLDivElement>(null);
	const drag = useRef<Drag | null>(null);
	const inside = useRef<string | null>(null);
	const [typedAway] = useState(() => new TypedAway());
	const { waitsForText, round } = useStandby(editing !== null);
	// The letters went into a text, so a Backspace after it is about the element again.
	useEffect(() => typedAway.clear(), [typedAway, editing]);
	const marquee = useRef<SVGRectElement>(null);
	/** What stays under the pointer while the scale changes. */
	const pin = useRef<{ x: number; y: number; on: Point } | null>(null);
	const { readOnly } = shell;

	// Size of the slide on screen --------------------------------------------------------------------------------

	useLayoutEffect(() => {
		const node = scroller.current!;
		const fit = () => {
			// By the outer width, which neither the slide nor a scroll bar changes. Both in one step, or the slide would jump twice.
			const side = SIDE[node.offsetWidth < NARROW_PX ? "narrow" : "wide"];
			const next =
				zoom === "fit" ? Math.max(0.1, Math.min((node.clientWidth - 2 * side - 2) / size.w, (node.clientHeight - ROOM) / size.h)) : zoom;
			const now = view.get();
			if (Math.abs(next - now.scale) > 0.0005 || side !== now.margin) view.set({ scale: next, margin: side });
		};
		fit();
		const observer = new ResizeObserver(fit);
		observer.observe(node);
		return () => observer.disconnect();
	}, [view, zoom, size]);

	/** Zooms and keeps what is under `at` in its place. */
	const zoomTo = useCallback(
		(next: number, at?: { clientX: number; clientY: number }) => {
			const area = scroller.current!.getBoundingClientRect();
			const x = at?.clientX ?? area.left + area.width / 2;
			const y = at?.clientY ?? area.top + area.height / 2;
			const old = view.get().scale;
			const to = Math.max(0.1, Math.min(6, next));
			view.set({ zoom: to });
			if (to === old) return;
			// Several wheel events can come before one paint. The place under the pointer is the one from before the first.
			if (stage.current && (pin.current?.x !== x || pin.current.y !== y)) {
				const rect = stage.current.getBoundingClientRect();
				pin.current = { x, y, on: { x: (x - rect.left) / old, y: (y - rect.top) / old } };
			}
			view.set({ scale: to });
		},
		[view],
	);
	useLayoutEffect(() => {
		const held = pin.current;
		pin.current = null;
		if (!held || !stage.current) return;
		const node = scroller.current!;
		const rect = stage.current.getBoundingClientRect();
		node.scrollLeft = Math.round(node.scrollLeft + rect.left + held.on.x * scale - held.x);
		node.scrollTop = Math.round(node.scrollTop + rect.top + held.on.y * scale - held.y);
	}, [scale]);
	useEffect(() => {
		const node = scroller.current!;
		const onWheel = (event: WheelEvent) => {
			if (!event.ctrlKey && !event.metaKey) return;
			event.preventDefault();
			zoomTo(view.get().scale * Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.01)), event);
		};
		node.addEventListener("wheel", onWheel, { passive: false });
		return () => node.removeEventListener("wheel", onWheel);
	}, [view, zoomTo]);
	const [report] = useState(() => new ShellReport(shell));
	useEffect(() => () => report.stop(), [report]);
	useEffect(() => {
		void scale;
		void preview;
		report.moved();
	}, [scale, preview, report]);

	const toSlide = (event: { clientX: number; clientY: number }): Point => {
		const rect = stage.current!.getBoundingClientRect();
		return { x: (event.clientX - rect.left) / scale, y: (event.clientY - rect.top) / scale };
	};
	const toScreen = useCallback(
		(box: Box): DOMRect | null => {
			const rect = stage.current?.getBoundingClientRect();
			if (!rect) return null;
			const k = view.get().scale;
			return new DOMRect(rect.left + box.x * k, rect.top + box.y * k, box.w * k, box.h * k);
		},
		[view],
	);

	// What the shell asks for ------------------------------------------------------------------------------------

	const rectOf = useCallback(
		(anchor: DocAnchor): DOMRect | null => {
			const data = anchor.data as Partial<TextAnchorData>;
			const now = view.slide();
			if (!now || data.slide !== now.id) return null;
			if (anchor.kind === "slide") return stage.current?.getBoundingClientRect() ?? null;
			const el = shownSlide(now, view.get()).elements.find((entry) => entry.id === data.el);
			if (!el) return null;
			if (anchor.kind === "text") {
				const ytext = textAt(view.session.doc, el.id, data.cell);
				if (data.cell !== undefined && !ytext) return null;
				const range = ytext && resolveTextRange(view.session.doc, ytext, data as TextAnchorData, anchor.quote);
				const { theme } = view.get().deck!;
				const place = textPlace(el, data.cell, theme);
				const rects = range && place ? selectionRects(place.layout, range.from, range.to) : [];
				// Without its words a comment is on the cell, or on the whole element.
				const words = rects.length > 0 ? unionBounds(rects) : null;
				const box = words
					? { ...words, x: place!.x + words.x, y: place!.y + words.y }
					: el.type === "table" && data.cell !== undefined
						? cellBox(el, data.cell, theme)
						: null;
				if (box) {
					const centre = fromLocal({ x: box.x + box.w / 2, y: box.y + box.h / 2 }, el);
					return toScreen(bounds({ x: centre.x - box.w / 2, y: centre.y - box.h / 2, w: box.w, h: box.h, rot: el.rot }));
				}
			}
			return toScreen(bounds(el));
		},
		[view, toScreen],
	);

	const { bind } = shell;
	useEffect(() => {
		// When editing has just ended the field is still there, but about to go.
		view.keyboard = () => (view.get().editing && view.textSession?.field) || view.standby || stage.current;
		return bind({
			reveal(anchor, focus = true) {
				const data = anchor.data as Partial<TextAnchorData>;
				const target = view.get().deck?.slides.find((entry) => entry.id === data.slide);
				if (!target) return false;
				if (view.get().slideId !== target.id) view.open(target.id);
				if ((anchor.data as { notes?: string }).notes === "1") view.set({ notes: true });
				if (anchor.kind === "slide") return true;
				if (!target.elements.some((el) => el.id === data.el)) return false;
				const ytext = anchor.kind === "text" ? textAt(view.session.doc, data.el!, data.cell) : null;
				const range = ytext && resolveTextRange(view.session.doc, ytext, data as TextAnchorData, anchor.quote);
				if (focus && range && !readOnly)
					view.edit({ id: data.el!, ...(data.cell ? { cell: data.cell } : {}) }, { anchor: range.from, head: range.to });
				else view.select([data.el!]);
				return anchor.kind !== "text" || data.cell === undefined || ytext !== null;
			},
			rectOf,
			readChange: view.readChange,
			showChange: view.showChange,
			focus: () => view.focus(),
			canvasMinPx: CANVAS_MIN_PX,
		});
	}, [view, bind, rectOf, readOnly]);

	/** The other elements and the notes, which the bar of the shell leaves free. */
	const freeBeside = useCallback(
		(ids: readonly string[]): DOMRect[] => {
			const now = view.slide();
			if (!now) return [];
			const own = new Set(leavesOf(now, ids).map((el) => el.id));
			const boxes = shownSlide(now, view.get())
				.elements.filter((el) => el.type !== "group" && !own.has(el.id))
				.flatMap((el) => (el.type === "line" ? alongLine(el) : [bounds(el)]));
			const notes = scroller.current?.parentElement?.parentElement?.querySelector("[data-slide-notes]");
			return [...boxes.map(toScreen).filter((box) => box !== null), ...(notes ? [notes.getBoundingClientRect()] : [])];
		},
		[view, toScreen],
	);

	const makeSelection = useCallback((): ModeSelection | null => {
		// Others deleted it; it is drawn only until the composition ends.
		if (view.textSession?.gone || view.notesSession?.gone) return null;
		const { doc } = view.session;
		const { deck: decks, selected: ids, editing: edited, text: typed, slides, slidesPicked } = view.get();
		const now = view.slide();
		if (!now) return null;
		if (slidesPicked) {
			const anchors = decks!.slides.filter((entry) => slides.includes(entry.id)).map((entry) => slideAnchor(doc, entry.id));
			const [anchor, ...more] = anchors;
			return anchor
				? {
						anchor,
						more,
						quote: anchor.quote,
						label: more.length > 0 ? `${anchors.length} slides` : anchor.label,
						rect: () => {
							// The shell can ask once more when the last slide has just gone.
							const open = view.slide();
							return open ? rectOf(slideAnchor(doc, open.id)) : null;
						},
					}
				: null;
		}
		const there = ids.filter((id) => now.elements.some((el) => el.id === id));
		if (there.length === 0) return null;
		if (edited && typed && !typed.composing && typed.range.anchor !== typed.range.head) {
			const anchor = textAnchor(doc, edited.id, rangeStart(typed.range), rangeEnd(typed.range), edited.cell);
			return { anchor, quote: anchor.quote, label: anchor.label, rect: () => rectOf(anchor), avoid: () => freeBeside([edited.id]) };
		}
		const anchors = there.map((id) => elementAnchor(doc, id));
		return {
			anchor: anchors[0]!,
			more: anchors.slice(1),
			quote: anchors
				.map((anchor) => anchor.quote)
				.filter(Boolean)
				.join("\n"),
			label: anchors.length > 1 ? `${anchors[0]!.label.split(" · ")[0]} · ${anchors.length} elements` : anchors[0]!.label,
			rect: () => {
				const present = view.slide();
				const boxes = present ? boxesWithWords(shownSlide(present, view.get()), there, view.get().deck!.theme, edited?.cell) : [];
				return boxes.length > 0 ? toScreen(unionBounds(boxes)) : null;
			},
			avoid: () => freeBeside(there),
		};
	}, [view, rectOf, toScreen, freeBeside]);
	const pickedSlides = state.slidesPicked ? state.slides : null;
	useEffect(() => {
		void slide;
		void selected;
		void editing;
		void text;
		void pickedSlides;
		report.selection(() => ({
			selection: makeSelection(),
			place: JSON.stringify([
				slide ? boxesWithWords(shownSlide(slide, view.get()), selected, view.get().deck!.theme, editing?.cell) : [],
				(slide?.elements ?? []).map(bounds),
			]),
		}));
	}, [view, slide, selected, editing, text, pickedSlides, makeSelection, report]);

	// Pointer ----------------------------------------------------------------------------------------------------

	const others = (ids: ReadonlySet<string>): Box[] =>
		slide!.elements.filter((el) => !ids.has(el.id) && el.type !== "line" && el.type !== "group").map(bounds);

	const startText = (el: SlideElement, point: Point, whole: boolean): boolean => {
		const local = toLocal(point, el);
		let cell: string | undefined;
		if (el.type === "table") {
			const table = layoutTable(el, deck!.theme);
			cell = table.cells.find((entry) => local.x < table.xs[entry.col + 1]! && local.y < table.ys[entry.row + 1]!)?.key;
			if (!cell) return false;
		} else if (el.type !== "text" && el.type !== "shape") return false;
		const place = textPlace(el, cell, deck!.theme)!;
		const offset = offsetAt(place.layout, local.x - place.x, local.y - place.y);
		const caret = { anchor: offset, head: offset };
		view.edit({ id: el.id, ...(cell ? { cell } : {}) }, whole ? "all" : caret);
		view.clicked = caret;
		return true;
	};
	const editingOffset = (point: Point): number | null => {
		const el = shown?.elements.find((entry) => entry.id === editing?.id);
		const place = el && textPlace(el, editing!.cell, deck!.theme);
		if (!el || !place) return null;
		const local = toLocal(point, el);
		return offsetAt(place.layout, local.x - place.x, local.y - place.y);
	};

	const onPointerDown = (event: React.PointerEvent) => {
		typedAway.clear();
		if (event.button !== 0 || !slide || !shown) return;
		const point = toSlide(event);
		const target = event.target as Element;
		const handle = target.closest<SVGElement>("[data-handle]")?.dataset.handle;
		scroller.current!.setPointerCapture(event.pointerId);
		if (handle && !readOnly) {
			event.preventDefault();
			const leaves = leavesOf(slide, selected);
			const one = leaves.length === 1 ? leaves[0]! : null;
			const box = one ? { x: one.x, y: one.y, w: one.w, h: one.h, rot: one.rot } : { ...unionBounds(leaves.map(bounds)), rot: 0 };
			if (editing) view.endEditing();
			stage.current!.focus({ preventScroll: true });
			if (handle === "rotate") {
				drag.current = { kind: "rotate", box, from: angleAt(point, box), leaves };
			} else if (handle === "p1" || handle === "p2") drag.current = { kind: "end", id: selected[0]!, end: handle === "p1" ? 1 : 2 };
			else if (handle.startsWith("column") && one?.type === "table") {
				const widths = one.cols.map((col) => col.w);
				const total = widths.reduce((sum, width) => sum + width, 0);
				drag.current = {
					kind: "column",
					id: one.id,
					index: Number(handle.slice(6)),
					start: toLocal(point, one),
					table: one,
					widths: widths.map((width) => (width * one.w) / total),
				};
			} else drag.current = { kind: "resize", start: point, handle: handle as Handle, box, leaves };
			return;
		}
		const hit = elementAt(shown, point, REACH_PX / scale);
		if (editing && hit?.id === editing.id) {
			event.preventDefault();
			const el = hit;
			if (el.type === "table") {
				const local = toLocal(point, el);
				const table = layoutTable(el, deck!.theme);
				const cell = table.cells.find((entry) => local.x < table.xs[entry.col + 1]! && local.y < table.ys[entry.row + 1]!);
				if (cell && cell.key !== editing.cell) {
					startText(el, point, false);
					drag.current = { kind: "text" };
					return;
				}
			}
			const offset = editingOffset(point);
			if (offset === null) return;
			view.focus();
			if (view.textSession?.composing) return;
			const range = { anchor: event.shiftKey && view.textSession ? view.textSession.state.range.anchor : offset, head: offset };
			view.clicked = range;
			view.textSession?.select(range);
			drag.current = { kind: "text" };
			return;
		}
		if (editing) view.endEditing();
		event.preventDefault();
		stage.current!.focus({ preventScroll: true });
		if (!hit) {
			inside.current = null;
			drag.current = { kind: "marquee", start: point, keep: event.shiftKey ? selected : [] };
			if (!event.shiftKey) view.select([]);
			return;
		}
		if (inside.current && !leavesOf(slide, [inside.current]).some((el) => el.id === hit.id)) inside.current = null;
		const root = rootOf(slide, hit.id, inside.current);
		if (event.shiftKey || (MAC ? event.metaKey : event.ctrlKey)) {
			view.select(selected.includes(root) ? selected.filter((id) => id !== root) : [...selected, root]);
			return;
		}
		const already = selected.includes(root);
		const ids = already ? selected : [root];
		if (!already) view.select(ids);
		if (!readOnly) drag.current = { kind: "move", start: point, ids, moved: false, click: already ? hit.id : null, copy: event.altKey };
	};

	const onPointerMove = (event: React.PointerEvent) => {
		const now = drag.current;
		if (!now || !slide) return;
		const point = toSlide(event);
		const free = MAC ? event.metaKey : event.ctrlKey;
		const reach = free ? 0 : SNAP_PX / scale;
		if (now.kind === "text") {
			const offset = editingOffset(point);
			const session = view.textSession;
			if (offset !== null && session && offset !== session.state.range.head)
				session.select({ anchor: session.state.range.anchor, head: offset });
			return;
		}
		if (now.kind === "marquee") {
			const box = marqueeBox(point, now.start);
			for (const [key, value] of Object.entries({ x: box.x, y: box.y, width: box.w, height: box.h, visibility: "visible" }))
				marquee.current?.setAttribute(key, String(value));
			const found = slide.elements.filter((el) => el.type !== "group" && overlaps(bounds(el), box)).map((el) => rootOf(slide, el.id, null));
			const next = [...new Set([...now.keep, ...found])];
			if (next.join() !== view.get().selected.join()) view.select(next);
			return;
		}
		if (now.kind === "move") {
			const way = { x: point.x - now.start.x, y: point.y - now.start.y };
			if (!now.moved && Math.hypot(way.x, way.y) * scale < 3) return;
			now.moved = true;
			const leaves = leavesOf(slide, now.ids);
			const snap = { others: others(new Set(now.copy ? [] : leaves.map((el) => el.id))), page: size, reach };
			const made = moveGesture(leaves, way, snap, { shift: event.shiftKey });
			view.set({ preview: changesOf(leaves, made), guides: made.guides });
			return;
		}
		if (now.kind === "resize") {
			const { box, handle, leaves } = now;
			const image = leaves.length === 1 && leaves[0]!.type === "image";
			const made = resizeGesture(
				box,
				handle,
				{ x: point.x - now.start.x, y: point.y - now.start.y },
				{ others: others(new Set(leaves.map((el) => el.id))), page: size, reach },
				{
					ratio: event.shiftKey !== (image && handle.length === 2),
					centred: event.altKey,
					single: leaves.length === 1 && leaves[0]!.type !== "line",
				},
			);
			view.set({ preview: changesOf(leaves, made), guides: made.guides });
			return;
		}
		if (now.kind === "rotate") {
			const first = now.leaves.length === 1 ? now.leaves[0]!.rot : 0;
			const made = rotateGesture(now.box, angleAt(point, now.box) - now.from, first, { steps: event.shiftKey, free });
			view.set({ preview: changesOf(now.leaves, made) });
			return;
		}
		if (now.kind === "column") {
			const widths = [...now.widths];
			const shift = Math.max(20 - widths[now.index]!, Math.min(widths[now.index + 1]! - 20, toLocal(point, now.table).x - now.start.x));
			widths[now.index]! += shift;
			widths[now.index + 1]! -= shift;
			view.set({ preview: new Map([[now.id, { cols: widths }]]) });
			return;
		}
		const line = slide.elements.find((el) => el.id === now.id);
		if (line?.type !== "line") return;
		// An end near the middle of a side sticks to it and follows the element from then on.
		let best: { el: string; side: string; at: [number, number]; distance: number } | null = null;
		if (!free)
			for (const el of slide.elements) {
				if (el.type === "line" || el.type === "group" || el.type === "chart") continue;
				for (const side of SIDES) {
					const at = sidePoint(el, side);
					const distance = Math.hypot(at[0] - point.x, at[1] - point.y);
					if (distance < 14 / scale && (!best || distance < best.distance)) best = { el: el.id, side, at, distance };
				}
			}
		let end: [number, number] = best?.at ?? [point.x, point.y];
		const fixed = now.end === 1 ? line.p2 : line.p1;
		if (!best && event.shiftKey) {
			const { x, y } = straighten({ x: end[0], y: end[1] }, { x: fixed[0], y: fixed[1] });
			end = [x, y];
		}
		const link = best ? { el: best.el, side: best.side } : null;
		view.set({ preview: new Map([[now.id, now.end === 1 ? { p1: end, from: link } : { p2: end, to: link }]]) });
	};

	const onPointerUp = (event: React.PointerEvent) => {
		const now = drag.current;
		drag.current = null;
		marquee.current?.setAttribute("visibility", "hidden");
		if (!now || !slide) return;
		const changes = view.get().preview;
		if (now.kind === "move" && !now.moved) {
			// A click on what was already selected goes one step in: to a member of the group, or into the text.
			if (!now.click) return;
			if (now.ids.length > 1) view.select([rootOf(slide, now.click, inside.current)]);
			else {
				const el = slide.elements.find((entry) => entry.id === now.click)!;
				if (now.ids[0] === el.id) startText(el, toSlide(event), false);
			}
			return;
		}
		if (now.kind === "move" && now.copy && changes) {
			const [first] = leavesOf(slide, now.ids);
			const to = first && changes.get(first.id);
			if (first && to) {
				const [dx, dy] = "x" in to ? [to.x - first.x, to.y - first.y] : [0, 0];
				view.set({ preview: null, guides: [] });
				view.duplicateAt(now.ids, dx, dy);
				return;
			}
		}
		if (changes) view.commit(changes);
	};
	const onDoubleClick = (event: React.MouseEvent) => {
		if (!slide || readOnly) return;
		if (editing) {
			// The first of the two clicks already put the caret there. The second one takes the word.
			const session = view.textSession;
			const offset = editingOffset(toSlide(event));
			if (!session || offset === null) return;
			const word = [...new Intl.Segmenter(undefined, { granularity: "word" }).segment(session.state.text)].find(
				(part) => offset >= part.index && offset < part.index + part.segment.length,
			);
			if (!word) return;
			view.clicked = { anchor: word.index, head: word.index + word.segment.length };
			session.select(view.clicked);
			return;
		}
		const point = toSlide(event);
		const hit = elementAt(slide, point, REACH_PX / scale);
		if (!hit) return;
		const root = rootOf(slide, hit.id, inside.current);
		if (root !== hit.id) {
			inside.current = root;
			view.select([rootOf(slide, hit.id, root)]);
		} else if (hit.type === "chart") view.set({ selected: [hit.id], dataOpen: true });
		else startText(hit, point, false);
	};
	const cancelDrag = (): boolean => {
		if (!drag.current) return false;
		drag.current = null;
		view.set({ preview: null, guides: [] });
		marquee.current?.setAttribute("visibility", "hidden");
		return true;
	};

	// Keyboard ---------------------------------------------------------------------------------------------------

	/** Keys that work with and without a text caret. */
	const sharedKey = (event: React.KeyboardEvent): boolean => {
		const command = MAC ? event.metaKey : event.ctrlKey;
		const key = event.key.toLowerCase();
		if (!command) return false;
		if (key === "z" && !event.altKey) return (event.shiftKey ? view.undo.redo() : view.undo.undo(), true);
		if (key === "y" && !MAC) return (view.undo.redo(), true);
		if (key === "=" || key === "+") return (zoomTo(ZOOM_STEPS.find((step) => step > scale + 0.001) ?? scale), true);
		if (key === "-") return (zoomTo(ZOOM_STEPS.findLast((step) => step < scale - 0.001) ?? scale), true);
		if (key === "0" && !event.altKey) return (view.set({ zoom: "fit" }), true);
		return false;
	};
	const onKeyDown = (event: React.KeyboardEvent) => {
		// Keys from the text on the slide are about the text.
		if (event.target !== stage.current && event.target !== view.standby) return;
		if (typedAway.swallows(event, selected)) return;
		const command = MAC ? event.metaKey : event.ctrlKey;
		const { key } = event;
		const lower = key.toLowerCase();
		const run = (): boolean => {
			if (key === "Escape") {
				if (cancelDrag()) return true;
				if (selected.length === 0) return false;
				inside.current = null;
				return (view.select([]), true);
			}
			if (key === "PageDown" || (selected.length === 0 && key === "ArrowDown")) return (view.step(1), true);
			if (key === "PageUp" || (selected.length === 0 && key === "ArrowUp")) return (view.step(-1), true);
			if (command && lower === "a")
				return (view.select([...new Set(slide?.elements.filter((el) => el.parent === null).map((el) => el.id))]), true);
			if (key === "Tab" && slide && slide.elements.length > 0) {
				const roots = slide.elements.filter((el) => el.parent === null);
				const at = roots.findIndex((el) => el.id === selected[0]);
				const next = at + (event.shiftKey ? -1 : 1);
				// Past the last one the focus moves on, so that the keyboard is never trapped here.
				if (!roots[next] && at !== -1) return (view.select([]), false);
				return (view.select([(roots[next] ?? roots[event.shiftKey ? roots.length - 1 : 0])!.id]), true);
			}
			if (readOnly) return false;
			if (sharedKey(event)) return true;
			if (key.startsWith("Arrow") && selected.length > 0 && !command) {
				const step = event.shiftKey ? 10 : 1;
				view.nudge(
					key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0,
					key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0,
				);
				return true;
			}
			if ((key === "Delete" || key === "Backspace") && selected.length > 0) return (view.deleteSelected(), true);
			if (command && lower === "d") return (view.duplicateSelected(), true);
			if (command && lower === "g") return (event.shiftKey ? view.ungroup() : view.group(), true);
			if (command && (event.code === "BracketRight" || event.code === "BracketLeft")) {
				const up = event.code === "BracketRight";
				return (view.stack(event.shiftKey ? (up ? "front" : "back") : up ? "forward" : "backward"), true);
			}
			const [only] = selected.length === 1 ? (slide?.elements.filter((el) => el.id === selected[0]) ?? []) : [];
			if (only && (key === "Enter" || key === "F2")) {
				if (only.type === "text" || only.type === "shape") return (view.edit({ id: only.id }, "all"), true);
				if (only.type === "table") return (view.edit({ id: only.id, cell: `${only.rows[0]!.id}:${only.cols[0]!.id}` }, "all"), true);
				if (only.type === "chart") return (view.set({ dataOpen: true }), true);
			}
			return false;
		};
		if (run()) event.preventDefault();
	};

	useCanvasClipboard(stage, {
		copy(data, cut) {
			if (!view.copy(data)) return false;
			if (!cut || readOnly) return true;
			if (editing) view.textSession?.insert("");
			else if (view.get().slidesPicked) view.deleteSlides();
			else view.deleteSelected();
			return true;
		},
		paste(data) {
			if (readOnly) return false;
			view
				.paste(data)
				.catch((error: unknown) => shell.notify(`Pasting failed: ${error instanceof Error ? error.message : String(error)}`, "error"));
			return true;
		},
	});
	const drop = (event: React.DragEvent) => {
		const file = [...event.dataTransfer.files].find((entry) => entry.type.startsWith("image/"));
		if (!file || readOnly) return;
		event.preventDefault();
		view.insertImage(file).catch((error: unknown) => shell.notify(error instanceof Error ? error.message : String(error), "error"));
	};

	const picked = shown?.elements.filter((el) => selected.includes(el.id)) ?? [];
	// From the document and not from the drag, so that the handle does not jump while it turns the element.
	const turner = turnerSide(selected.length === 1 ? (slide?.elements.find((el) => el.id === selected[0])?.rot ?? 0) : 0);
	const [single] = selected.length === 1 ? picked : [];
	const writing = editing ?? (waitsForText && single && (single.type === "text" || single.type === "shape") ? { id: single.id } : null);
	const active = writing ? shown?.elements.find((el) => el.id === writing.id) : undefined;
	return (
		<div className="relative min-h-0 flex-1">
			<div
				ref={scroller}
				className="absolute inset-0 overflow-auto bg-sidebar"
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerUp}
				onPointerCancel={cancelDrag}
				onDoubleClick={onDoubleClick}
				onDragOver={(event) => event.dataTransfer.types.includes("Files") && event.preventDefault()}
				onDrop={drop}
				data-slide-scroller=""
			>
				<div className="grid min-h-full w-max min-w-full place-items-center" style={{ padding: `${PADDING}px ${margin}px` }}>
					{shown ? (
						<div
							ref={stage}
							role="application"
							aria-label={numbers.has(shown.id) ? `Slide ${numbers.get(shown.id)} of ${numbers.size}` : "Deleted slide"}
							// biome-ignore lint/a11y/noNoninteractiveTabindex: the slide takes the keyboard for moving, copying, and typing
							tabIndex={0}
							onKeyDownCapture={(event) => (event.metaKey || event.ctrlKey) && report.flush()}
							onKeyDown={onKeyDown}
							onFocus={(event) => event.target === stage.current && view.standby?.focus({ preventScroll: true })}
							className={"relative shrink-0 border border-line outline-none select-none" + (pickedSlides ? " ring-2 ring-blue-glyph" : "")}
							style={{ width: size.w * scale + 2, height: size.h * scale + 2 }}
							data-slide-stage={shown.id}
							onPointerOver={(event) => {
								const el = (event.target as Element).closest<HTMLElement>("[data-el]")?.dataset.el;
								if (el)
									shell.highlightPlace?.(shell.changes.find((c) => c.part && (c.anchor.data as { el?: string }).el === el)?.part?.key);
							}}
							onPointerLeave={() => shell.highlightPlace?.()}
							data-own-ground=""
						>
							<div className="absolute inset-0">
								<div className="absolute inset-0 overflow-hidden">
									<Scene deck={deck!} slide={shown} assets={state.assets} scope="main" prompts={!readOnly} editing={editing?.id ?? null} />
								</div>
								<Problems slide={shown} deck={deck!} scale={scale} />
								<ProposedMarks
									host={stage}
									changes={shell.changes}
									selected={selected}
									id={shown.id}
									x={0}
									y={0}
									k={scale}
									boxes={() => new Map(shown.elements.map((el) => [el.id, bounds(el)]))}
								/>
								<Marks slide={shown} shell={shell} rectOf={rectOf} stage={stage} revision={`${scale}:${preview ? "drag" : ""}`} />
								<svg
									className="pointer-events-none absolute inset-0 size-full overflow-visible"
									viewBox={`0 0 ${size.w} ${size.h}`}
									aria-hidden="true"
								>
									{guides.map((guide) => (
										<line
											key={`${guide.axis}:${guide.at}:${guide.from}`}
											{...(guide.axis === "x"
												? { x1: guide.at, x2: guide.at, y1: guide.from, y2: guide.to }
												: { y1: guide.at, y2: guide.at, x1: guide.from, x2: guide.to })}
											className="stroke-(--slide-guide)"
											strokeWidth={(guide.gap ? 2 : 1) / scale}
											data-slide-guide=""
										/>
									))}
									{picked.length > 0 && (
										<SelectionFrame
											picked={picked}
											slide={shown}
											scale={scale}
											turner={turner}
											reach={TURNER_PX[margin === SIDE.narrow ? "narrow" : "wide"]}
											readOnly={readOnly}
											editing={editing !== null}
											theme={deck!.theme}
										/>
									)}
									<rect
										ref={marquee}
										visibility="hidden"
										className="fill-(--slide-select-wash) stroke-(--slide-select)"
										strokeWidth={1 / scale}
									/>
								</svg>
								{writing && active && !readOnly && (
									<TextLayer
										key={`${writing.id}:${writing.cell ?? ""}:${round}`}
										view={view}
										el={active}
										editing={writing}
										standby={!editing}
										theme={deck!.theme}
										scale={scale}
										onKeyDown={(event) => sharedKey(event) && event.preventDefault()}
									/>
								)}
							</div>
						</div>
					) : (
						<p className="text-[13px] text-muted">This deck has no slides. Start with “Add slide”.</p>
					)}
				</div>
			</div>
			{!readOnly && shown && <FormatBar view={view} shell={shell} />}
			{state.dataOpen && picked[0]?.type === "chart" && !readOnly && <ChartData view={view} el={picked[0]} />}
			<ZoomControl view={view} zoomTo={zoomTo} />
		</div>
	);
}

/** Outline and handles of what is selected. */
function SelectionFrame({
	picked,
	slide,
	scale,
	turner,
	reach,
	readOnly,
	editing,
	theme,
}: {
	picked: SlideElement[];
	slide: Slide;
	scale: number;
	turner: Handle;
	reach: number;
	readOnly: boolean;
	editing: boolean;
	theme: Parameters<typeof layoutTable>[1];
}) {
	const px = 1 / scale;
	const only = picked.length === 1 ? picked[0]! : null;
	const stroke = { className: "fill-none stroke-(--slide-select)", strokeWidth: 1.5 * px };
	const knob = (name: string, at: Point, cursor: string, round = false) => (
		<rect
			key={name}
			data-handle={name}
			x={at.x - 4.5 * px}
			y={at.y - 4.5 * px}
			width={9 * px}
			height={9 * px}
			rx={(round ? 4.5 : 2) * px}
			className="pointer-events-auto fill-white stroke-(--slide-select)"
			strokeWidth={1.25 * px}
			style={{ cursor }}
		/>
	);
	if (only?.type === "line") {
		return (
			<g data-slide-selection="">
				<path
					d={`M${linePoints(only)
						.map((point) => point.join(" "))
						.join("L")}`}
					{...stroke}
				/>
				{!readOnly && [
					knob("p1", { x: only.p1[0], y: only.p1[1] }, "move", true),
					knob("p2", { x: only.p2[0], y: only.p2[1] }, "move", true),
				]}
			</g>
		);
	}
	const box = only ?? { ...unionBounds(picked.map(bounds)), rot: 0 };
	const local = { x: 0, y: 0, w: box.w, h: box.h };
	const edge = handlePoint(turner, local);
	const out = { n: [0, -1], e: [1, 0], s: [0, 1], w: [-1, 0] }[turner as "n" | "e" | "s" | "w"];
	const turn = { x: edge.x + out[0]! * reach * px, y: edge.y + out[1]! * reach * px };
	const small = Math.min(box.w, box.h) * scale < 28;
	return (
		<g data-slide-selection="">
			{!only && picked.map((el) => <rect key={el.id} {...boundsRect(el)} {...stroke} strokeWidth={px} />)}
			<g transform={`translate(${box.x} ${box.y}) rotate(${box.rot} ${box.w / 2} ${box.h / 2})`}>
				<rect
					width={box.w}
					height={box.h}
					{...stroke}
					strokeDasharray={editing || only?.type === "group" ? `${4 * px} ${3 * px}` : undefined}
				/>
				{only?.type === "table" &&
					!readOnly &&
					layoutTable(only, theme)
						.xs.slice(1, -1)
						.map((x, i) => (
							<rect
								key={only.cols[i]!.id}
								data-handle={`column${i}`}
								x={x - 3 * px}
								y={0}
								width={6 * px}
								height={box.h}
								className="pointer-events-auto fill-transparent hover:fill-(--slide-select-hover)"
								style={{ cursor: "col-resize" }}
							/>
						))}
				{!readOnly && (
					<>
						<path d={`M${edge.x} ${edge.y}L${turn.x} ${turn.y}`} {...stroke} strokeWidth={px} />
						{knob("rotate", turn, "grab", true)}
						{HANDLES.filter((handle) => !small || handle.length === 2).map((handle) =>
							knob(handle, handlePoint(handle, local), cursorOf(handle, box.rot)),
						)}
					</>
				)}
			</g>
			{only && only.parent !== null && (
				<rect
					{...boundsRect(slide.elements.find((el) => el.id === only.parent)!)}
					{...stroke}
					strokeWidth={px}
					strokeDasharray={`${4 * px} ${3 * px}`}
				/>
			)}
		</g>
	);
}
/** The side of the element that faces right on the screen: the shell puts its box above the selection, or below it. */
function turnerSide(rot: number): Handle {
	const away = (angle: number) => Math.abs(((((angle + rot - 30) % 360) + 540) % 360) - 180);
	return (
		[
			["e", 0],
			["s", 90],
			["w", 180],
			["n", 270],
		] as const
	).reduce((best, side) => (away(side[1]) < away(best[1]) ? side : best))[0];
}
const boundsRect = (el: SlideElement) => {
	const box = bounds(el);
	return { x: box.x, y: box.y, width: box.w, height: box.h };
};
const CURSORS = ["ns-resize", "nesw-resize", "ew-resize", "nwse-resize"];
const cursorOf = (handle: Handle, rot: number): string =>
	CURSORS[Math.round(({ n: 0, ne: 45, e: 90, se: 135, s: 180, sw: 225, w: 270, nw: 315 }[handle] + rot) / 45) % 4]!;

/** Text that does not fit is drawn in full, with a line where its box ends and a word about it. */
function Problems({ slide, deck, scale }: { slide: Slide; deck: NonNullable<ReturnType<SlidesView["get"]>["deck"]>; scale: number }) {
	return slide.elements.map((el) => {
		let past = 0;
		let height = el.h;
		if (el.type === "text" || el.type === "shape") {
			const layout = layoutElementText(el, deck.theme);
			past = layout.overflowY || layout.overflowX;
			height = Math.max(el.h, layout.height + 2 * el.style.inset);
		} else if (el.type === "table") {
			const layout = layoutTable(el, deck.theme);
			const bottom = el.y + layout.ys.at(-1)!;
			past = layout.overflowX || Math.max(0, bottom - deck.size.h);
			height = layout.ys.at(-1)!;
		}
		if (past === 0) return null;
		return (
			<div
				key={el.id}
				className="pointer-events-none absolute border border-dashed border-yellow-glyph"
				style={{
					left: el.x * scale,
					top: el.y * scale,
					width: el.w * scale,
					height: height * scale,
					transformOrigin: `${(el.w / 2) * scale}px ${(el.h / 2) * scale}px`,
					transform: el.rot === 0 ? undefined : `rotate(${el.rot}deg)`,
				}}
				data-slide-overflow={el.id}
			>
				<span className="absolute top-full right-0 mt-0.5 rounded-[4px] bg-yellow-soft px-1.5 py-0.5 text-meta whitespace-nowrap text-yellow">
					Text does not fit
				</span>
			</div>
		);
	});
}

function markStyle(kind: "thread" | "change", active: boolean, wholeSlide: boolean): string {
	if (kind === "change") return active ? "outline-2 outline-green-glyph" : wholeSlide ? "" : "outline-1 outline-green-glyph/60";
	if (wholeSlide) return active ? "outline-2 outline-yellow-glyph" : "";
	return active ? "bg-yellow-glyph/30" : "bg-yellow-glyph/15";
}

function Marks({
	slide,
	shell,
	rectOf,
	stage,
	revision,
}: {
	slide: Slide;
	shell: ModeProps["shell"];
	rectOf: (anchor: DocAnchor) => DOMRect | null;
	stage: React.RefObject<HTMLDivElement | null>;
	revision: string;
}) {
	const refs = useRef(new Map<string, HTMLButtonElement>());
	const here = (anchor: DocAnchor): boolean => (anchor.data as { slide?: string }).slide === slide.id;
	const threads = shell.threads.filter((mark) => here(mark.anchor));
	const changes = shell.changes.filter((mark) => !mark.proposed && here(mark.anchor));
	useLayoutEffect(() => {
		void revision;
		const origin = stage.current?.getBoundingClientRect();
		const entries = new Map<string, ThreadMark | ChangeMark>();
		for (const entry of threads) entries.set("t:" + entry.id, entry);
		changes.forEach((entry, i) => entries.set("c:" + entry.id + ":" + i, entry));
		const slots = new Map<string, number>();
		for (const [key, node] of refs.current) {
			const mark = entries.get(key);
			const rect = mark && rectOf(mark.anchor);
			node.style.display = rect && origin ? "" : "none";
			if (rect && origin) {
				// Keep coincident markers apart, above the resize handles.
				const corner = Math.round(rect.right) + ":" + Math.round(rect.top);
				const slot = slots.get(corner) ?? 0;
				slots.set(corner, slot + 1);
				node.style.setProperty("--mark-shift", slot * 16 + "px");
				Object.assign(node.style, {
					left: `${rect.left - origin.left - 1}px`,
					top: `${rect.top - origin.top - 1}px`,
					width: `${rect.width}px`,
					height: `${rect.height}px`,
				});
			}
		}
	});
	const mark = (key: string, kind: "thread" | "change", entry: ThreadMark | ChangeMark, onClick: () => void) => (
		<Pressable
			key={key}
			ref={(node) => {
				if (node) refs.current.set(key, node);
				else refs.current.delete(key);
			}}
			type="button"
			tabIndex={-1}
			aria-label={kind === "thread" ? "Open comment" : "Open agent change"}
			className={`pointer-events-none absolute rounded-xs ${markStyle(kind, entry.active, entry.anchor.kind === "slide")}`}
			data-slide-mark={kind}
			data-doc-change={kind === "change" ? entry.id : undefined}
			data-doc-thread={kind === "thread" ? entry.id : undefined}
		>
			<span
				className={`pointer-events-auto absolute -right-2 size-3.5 cursor-pointer rounded-full border-2 border-white ${kind === "thread" ? "bg-yellow-glyph" : "bg-green-glyph"}`}
				style={{
					top: entry.anchor.kind === "slide" ? -8 : -20,
					marginRight: "var(--mark-shift)",
				}}
				onPointerDown={(event) => event.stopPropagation()}
				onClick={onClick}
			/>
		</Pressable>
	);
	return (
		<>
			{changes.map((entry, i) => mark(`c:${entry.id}:${i}`, "change", entry, () => shell.activateChange(entry.id)))}
			{threads.map((entry) => mark(`t:${entry.id}`, "thread", entry, () => shell.activateThread(entry.id)))}
		</>
	);
}
