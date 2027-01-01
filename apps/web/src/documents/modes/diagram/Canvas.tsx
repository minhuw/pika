import { ProposedMarks } from "../../canvas/ProposedMarks";
import "../../canvas/ground.css";
import "./diagram.css";
import {
	type Box,
	bounds,
	centreOf,
	fromLocal,
	HANDLES,
	type Handle,
	handlePoint,
	isEmptyRich,
	offsetAt,
	overlaps,
	type Point,
	plainText,
	selectionRects,
	toLocal,
	unionBounds,
} from "@pika/docs-canvas";
import {
	angleAt,
	type Guide,
	marqueeBox,
	moveGesture,
	type Placed,
	rangeEnd,
	rangeStart,
	resizeGesture,
	rotateGesture,
	ShellReport,
	straighten,
} from "@pika/docs-canvas/editor";
import {
	bendsInUse,
	courseOf,
	type DiagramElement,
	type DiagramTheme,
	type EdgeElement,
	type EdgeEnd,
	edgePath,
	elementAnchor,
	layoutLabel,
	layoutNode,
	type NodeElement,
	type Page,
	project,
	type TextAnchorData,
	textAnchor,
	textAt,
	textBox,
	touchAt,
	withInside,
} from "@pika/docs-diagram";
import type { DocAnchor, DocumentSession } from "@pika/documents";
import { resolveTextRange } from "@pika/documents";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore as useZustand } from "zustand";
import { Pressable } from "../../../components/ui/pressable";
import { usePhoneViewport } from "../../../lib/phone";
import { useAppliedTheme } from "../../../lib/theme";
import { darkInk } from "../../canvas/darkInk";
import { alongPoints } from "../../canvas/freeSpot";
import { TextField, type TextPlace } from "../../canvas/TextField";
import { TypedAway } from "../../canvas/typedAway";
import { useCanvasClipboard } from "../../canvas/useClipboard";
import { useStandby } from "../../canvas/useStandby";
import { isComposing } from "../../hooks";
import type { ModeProps, ModeSelection } from "../../mode";
import { Figure } from "./Figure";
import { FormatBar } from "./FormatBar";
import { takeLosses } from "./files";
import { attachAt, bendsBefore, boxesOf, boxOf, elementAt, PORTS, rootOf } from "./hit";
import { type Change, type DiagramView, GRID, messageOf, moveChanges, shownPage, viewOf } from "./view";
import { ZoomControl } from "./ZoomControl";

const MAC = /Mac|iP(hone|ad)/.test(navigator.platform);
const SNAP_PX = 6;
const REACH_PX = 6;
const PORT_PX = 9;
/** Width of what the bar of the shell leaves free along a line, so that the line can still be clicked. */
const LINE_PX = 16;
/** A label is not laid out when its line, or its place beside it, is farther than this from what is in view. No label is wider. */
const LABEL_REACH = 160;
/** Distance of the connecting dots from the shape. */
const DOT_PX = 18;
/** Width of the strip at the edge of the canvas in which a drag pans the view. */
const EDGE_PX = 32;
/** Speed of that, in pixels per second: for each pixel that the pointer is into the strip or beyond it, and at most. */
const PULL = 12;
const MAX_PULL = 2400;
/** Beside a side panel the figure keeps this much, as a slide does. */
const CANVAS_MIN_PX = 560;
/** How far a coordinate is into the strips at both ends of a length, or beyond. Negative at the beginning. */
const pastEdge = (at: number, length: number): number => Math.max(0, at - (length - EDGE_PX)) - Math.max(0, EDGE_PX - at);
export const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];
export const zoomStep = (view: DiagramView, by: 1 | -1): void => {
	const { k } = view.get().port;
	view.zoom((by > 0 ? ZOOM_STEPS.find((step) => step > k + 0.001) : ZOOM_STEPS.findLast((step) => step < k - 0.001)) ?? k);
};
const SIDES = { n: [0.5, 0, 0, -1], e: [1, 0.5, 1, 0], s: [0.5, 1, 0, 1], w: [0, 0.5, -1, 0] } as const;
type Side = keyof typeof SIDES;

type Drag =
	| { kind: "pan"; x: number; y: number }
	| { kind: "move"; start: Point; ids: string[]; moved: boolean; click: string | null; copy: boolean; by: Point }
	| { kind: "marquee"; start: Point; keep: string[] }
	| { kind: "resize"; start: Point; handle: Handle; box: Placed; nodes: NodeElement[] }
	| { kind: "rotate"; box: Box; from: number; nodes: NodeElement[] }
	/** One end of a line that is there. */
	| { kind: "end"; id: string; end: "from" | "to"; moved: boolean }
	/** A new line. `side` is set when it began at the dot of a shape. */
	| { kind: "connect"; from: EdgeEnd | null; start: Point; side: Side | null; moved: boolean }
	| { kind: "bend"; id: string; index: number; fresh: boolean; start: Point; moved: boolean }
	| { kind: "label"; id: string; grab: Point; start: Point; moved: boolean }
	| { kind: "text" };

/** Where the text of an element is laid out, and the box it is measured from. */
export function textPlace(el: DiagramElement, theme: DiagramTheme): { box: Placed; place: TextPlace } | null {
	if (el.type === "group") return null;
	if (el.type === "node") {
		const { x, y } = textBox(el);
		return { box: el, place: { layout: layoutNode(el, theme), x, y } };
	}
	const label = layoutLabel(el, theme, true);
	return label && { box: { ...label.box, rot: 0 }, place: { layout: label.layout, x: 0, y: 0 } };
}

/** Where the place of a comment is on a page as it is shown. */
function placeOnPage(page: Page, theme: DiagramTheme, doc: DocumentSession["doc"], anchor: DocAnchor): Box | null {
	const data = anchor.data as Partial<TextAnchorData>;
	if (data.page !== page.id || anchor.kind === "page") return null;
	const el = page.elements.find((entry) => entry.id === data.el);
	if (!el) return null;
	if (anchor.kind === "text") {
		const words = textAt(doc, el.id);
		const range = words && resolveTextRange(doc, words, data as TextAnchorData, anchor.quote);
		const box = range && wordsBox(el, theme, range.from, range.to);
		if (box) return box;
	}
	return boxOf(el);
}
/** Where some of the words of an element are. */
function wordsBox(el: DiagramElement, theme: DiagramTheme, from: number, to: number): Box | null {
	const at = textPlace(el, theme);
	const rects = at ? selectionRects(at.place.layout, from, to) : [];
	if (!at || rects.length === 0) return null;
	const box = unionBounds(rects);
	const centre = fromLocal({ x: at.place.x + box.x + box.w / 2, y: at.place.y + box.y + box.h / 2 }, at.box);
	return bounds({ x: centre.x - box.w / 2, y: centre.y - box.h / 2, w: box.w, h: box.h, rot: at.box.rot });
}
/** An element with all of its words, which can go past it: those of a line always do. */
const boxWithWords = (el: DiagramElement, theme: DiagramTheme): Box => {
	const words = el.type === "group" ? null : wordsBox(el, theme, 0, plainText(el.text).length);
	return words ? unionBounds([boxOf(el), words]) : boxOf(el);
};
/**
 * What a bar above the page must not cover of an element, as far as it can be in `seen`. Of a container that is its title:
 * its ground is free, and what is in it counts for itself.
 */
function takenBy(el: DiagramElement, theme: DiagramTheme, seen: Box, px: number): Box[] {
	if (el.type === "group") return [];
	if (el.type === "node") {
		const box = bounds(el);
		if (!el.container || !overlaps(box, seen)) return [box];
		const title = wordsBox(el, theme, 0, plainText(el.text).length);
		return title ? [title] : [];
	}
	const reach = LABEL_REACH + Math.abs(el.label?.off ?? el.labelOff);
	const { x, y, w, h } = boxOf(el);
	if (!overlaps({ x: x - reach, y: y - reach, w: w + 2 * reach, h: h + 2 * reach }, seen)) return [];
	const size = LINE_PX * px;
	const line = alongPoints(courseOf(el), size).map((at) => ({ x: at.x - size / 2, y: at.y - size / 2, w: size, h: size }));
	const label = layoutLabel(el, theme);
	return label ? [...line, label.box] : line;
}
/** What changes when an element, or words that `takenBy` answers, take another place. */
const placeKey = (el: DiagramElement): unknown => {
	if (el.type === "group") return null;
	if (el.type === "edge") return [el.points, el.labelAt, el.labelOff, el.label, el.text, el.style];
	const box = [el.x, el.y, el.w, el.h, el.rot];
	return el.container ? [box, el.text, el.style] : box;
};

export function Canvas({ session, shell }: ModeProps) {
	const view = viewOf(session);
	const ready = useZustand(view.store, (state) => state.diagram !== null);
	const { notify } = shell;
	useEffect(() => {
		if (!ready) return;
		const lost = takeLosses(session.id);
		if (lost.length > 0) notify(`Not taken over from the file: ${lost.join("; ")}.`, "info");
	}, [ready, session, notify]);
	if (!ready) return <p className="p-8 text-[13px] text-muted">Loading the diagram…</p>;
	return <Stage view={view} shell={shell} />;
}

/** Whether letters typed on the selected element go into it. On a line or a picture only if it has words: a stray key must not label it. */
const holdsText = (el: DiagramElement): boolean =>
	el.type === "node" ? el.shape !== "image" || !isEmptyRich(el.text) : el.type === "edge" && !isEmptyRich(el.text);

function Stage({ view, shell }: { view: DiagramView; shell: ModeProps["shell"] }) {
	const state = useZustand(view.store);
	const { diagram, pageId, selected, editing, editWidth, preview, draft, guides, target, port, text, drawing, painter } = state;
	const { theme } = diagram!;
	const { k } = port;
	const px = 1 / k;
	const page = diagram!.pages.find((entry) => entry.id === pageId);
	const shown = useMemo(
		() => (page ? shownPage(page, { preview, editing, editWidth, text, diagram, draft }) : undefined),
		[page, preview, editing, editWidth, text, diagram, draft],
	);
	const dark = useAppliedTheme() === "dark" && !state.paper;
	const phone = usePhoneViewport();
	const root = useRef<HTMLDivElement>(null);
	const drag = useRef<Drag | null>(null);
	const remeasure = useRef<() => unknown>(() => {});
	const inside = useRef<string | null>(null);
	const [typedAway] = useState(() => new TypedAway());
	const { waitsForText, round } = useStandby(editing !== null);
	// The letters went into a text, so a Backspace after it is about the element again.
	useEffect(() => typedAway.clear(), [typedAway, editing]);
	const marquee = useRef<SVGRectElement>(null);
	const [hover, setHover] = useState<string | null>(null);
	const [space, setSpace] = useState(false);
	const { readOnly } = shell;

	// The part of the page that is seen --------------------------------------------------------------------------

	useLayoutEffect(() => {
		const node = root.current!;
		// While something is dragged, nothing moves under the pointer. The end of the drag measures again.
		const measure = () => !drag.current && view.resize({ w: node.clientWidth, h: node.clientHeight });
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		remeasure.current = measure;
		return () => observer.disconnect();
	}, [view]);
	useEffect(() => {
		const node = root.current!;
		const onWheel = (event: WheelEvent) => {
			// A menu above the canvas scrolls by itself.
			if ((event.target as Element).closest("[role=toolbar]")) return;
			event.preventDefault();
			const unit = event.deltaMode === 1 ? 16 : 1;
			const rect = node.getBoundingClientRect();
			if (event.ctrlKey || event.metaKey)
				view.zoom(view.get().port.k * Math.exp(-event.deltaY * unit * 0.01), { x: event.clientX - rect.left, y: event.clientY - rect.top });
			else if (event.shiftKey && event.deltaX === 0) view.pan(-event.deltaY * unit, 0);
			else view.pan(-event.deltaX * unit, -event.deltaY * unit);
		};
		node.addEventListener("wheel", onWheel, { passive: false });
		return () => node.removeEventListener("wheel", onWheel);
	}, [view]);
	const [report] = useState(() => new ShellReport<ModeSelection>(shell));
	useEffect(() => () => report.stop(), [report]);
	useEffect(() => {
		void port;
		void preview;
		report.moved();
	}, [port, preview, report]);

	/** Whether an event comes from a control above the canvas. Those of an open menu reach the canvas too, though it lies elsewhere in the page. */
	const foreign = (event: { target: EventTarget }): boolean => {
		const node = event.target as Element;
		return !root.current!.contains(node) || node.closest("[role=toolbar],[data-diagram-zoom],[data-diagram-mark]") !== null;
	};
	const toPage = (event: { clientX: number; clientY: number }): Point => {
		const rect = root.current!.getBoundingClientRect();
		const now = view.get().port;
		return { x: (event.clientX - rect.left - now.x) / now.k, y: (event.clientY - rect.top - now.y) / now.k };
	};
	const toScreen = useCallback(
		(box: Box | null): DOMRect | null => {
			const rect = root.current?.getBoundingClientRect();
			if (!rect || !box) return null;
			const now = view.get().port;
			return new DOMRect(rect.left + now.x + box.x * now.k, rect.top + now.y + box.y * now.k, box.w * now.k, box.h * now.k);
		},
		[view],
	);

	// What the shell asks for ------------------------------------------------------------------------------------

	const boxFor = useCallback(
		(anchor: DocAnchor): Box | null => {
			const now = view.get();
			const open = view.page(now);
			return open ? placeOnPage(shownPage(open, now), now.diagram!.theme, view.session.doc, anchor) : null;
		},
		[view],
	);
	const rectOf = useCallback(
		(anchor: DocAnchor): DOMRect | null =>
			anchor.kind === "page"
				? (anchor.data as { page?: string }).page === view.get().pageId
					? (root.current?.getBoundingClientRect() ?? null)
					: null
				: toScreen(boxFor(anchor)),
		[view, boxFor, toScreen],
	);

	const { bind } = shell;
	useEffect(() => {
		view.keyboard = () => (view.get().editing && view.textSession?.field) || view.standby || root.current;
		return bind({
			reveal(anchor, focus = true) {
				const data = anchor.data as Partial<TextAnchorData>;
				const found = view.get().diagram?.pages.find((entry) => entry.id === data.page);
				if (!found) return false;
				view.open(found.id);
				if (anchor.kind === "page") return true;
				if (!found.elements.some((el) => el.id === data.el)) return false;
				const words = anchor.kind === "text" ? textAt(view.session.doc, data.el!) : null;
				const range = words && resolveTextRange(view.session.doc, words, data as TextAnchorData, anchor.quote);
				if (focus && range && !readOnly) view.edit({ id: data.el! }, { anchor: range.from, head: range.to });
				else view.select([data.el!]);
				const box = boxFor(anchor);
				if (box) view.reveal(box);
				return true;
			},
			rectOf,
			readChange: view.readChange,
			showChange: view.showChange,
			focus: () => view.focus(),
			canvasMinPx: CANVAS_MIN_PX,
		});
	}, [view, bind, rectOf, boxFor, readOnly]);

	/** Elements as they are shown, with what is being typed. */
	const shownBoxes = useCallback(
		(ids: readonly string[]): Box[] => {
			const now = view.get();
			const open = view.page(now);
			if (!open) return [];
			return shownPage(open, now)
				.elements.filter((el) => ids.includes(el.id))
				.map((el) => boxWithWords(el, now.diagram!.theme));
		},
		[view],
	);
	/** The other elements in view, which the bar of the shell leaves free. What is inside of a selected element belongs to it, but not to its words. */
	const freeBeside = useCallback(
		(ids: readonly string[], words = false): DOMRect[] => {
			const now = view.get();
			const open = view.page(now);
			const rect = root.current?.getBoundingClientRect();
			if (!open || !rect) return [];
			const { x, y, k: scale } = now.port;
			const seen = { x: -x / scale, y: -y / scale, w: rect.width / scale, h: rect.height / scale };
			const own = words ? new Set(ids) : withInside(open, ids);
			return shownPage(open, now)
				.elements.filter((el) => !own.has(el.id))
				.flatMap((el) => takenBy(el, now.diagram!.theme, seen, 1 / scale))
				.filter((box) => overlaps(box, seen))
				.map((box) => toScreen(box)!);
		},
		[view, toScreen],
	);
	const makeSelection = useCallback((): ModeSelection | null => {
		// Others deleted it; it is drawn only until the composition ends.
		if (view.textSession?.gone) return null;
		const { doc } = view.session;
		const now = view.get();
		const there = view.elements(now).map((el) => el.id);
		if (there.length === 0) return null;
		if (now.editing && now.text && !now.text.composing && now.text.range.anchor !== now.text.range.head) {
			const anchor = textAnchor(doc, now.editing.id, rangeStart(now.text.range), rangeEnd(now.text.range));
			const { id } = now.editing;
			return { anchor, quote: anchor.quote, label: anchor.label, rect: () => rectOf(anchor), avoid: () => freeBeside([id], true) };
		}
		const anchors = there.map((id) => elementAnchor(doc, id));
		const quote = anchors.flatMap((anchor) => anchor.quote || []).join("\n");
		return {
			anchor: anchors[0]!,
			more: anchors.slice(1),
			quote,
			label: anchors.length > 1 ? `${view.page()!.name || "Page"} · ${anchors.length} elements` : anchors[0]!.label,
			rect: () => {
				const boxes = shownBoxes(there);
				return boxes.length > 0 ? toScreen(unionBounds(boxes)) : null;
			},
			avoid: () => freeBeside(there),
		};
	}, [view, rectOf, shownBoxes, toScreen, freeBeside]);
	useEffect(() => {
		void selected;
		void editing;
		void text;
		report.selection(() => {
			const selection = makeSelection();
			return { selection, place: selection ? JSON.stringify([shownBoxes(view.get().selected), page?.elements.map(placeKey)]) : "" };
		});
	}, [view, page, selected, editing, text, makeSelection, shownBoxes, report]);

	// Text -------------------------------------------------------------------------------------------------------

	const offsetIn = (id: string, point: Point): number | null => {
		const el = shown?.elements.find((entry) => entry.id === id);
		const at = el && textPlace(el, theme);
		if (!at) return null;
		const local = toLocal(point, at.box);
		return offsetAt(at.place.layout, local.x - at.place.x, local.y - at.place.y);
	};
	const startText = (id: string, point: Point): void => {
		const offset = offsetIn(id, point);
		if (offset === null) return;
		const caret = { anchor: offset, head: offset };
		view.edit({ id }, caret);
		view.clicked = caret;
	};

	// Pointer ----------------------------------------------------------------------------------------------------

	const others = (ids: ReadonlySet<string>): Box[] => page!.elements.filter((el) => el.type === "node" && !ids.has(el.id)).map(boxOf);
	/** Brings the corner of what is moved to the grid, on each axis where nothing else attracts it. */
	const onGrid = (made: ReturnType<typeof moveGesture>, frame: Box, way: Point): Point => {
		const by = made.point({ x: 0, y: 0 });
		if (!view.get().grid) return by;
		const at = (axis: "x" | "y"): number =>
			way[axis] === 0 || by[axis] === 0 || made.guides.some((guide) => guide.axis === axis)
				? by[axis]
				: Math.round((frame[axis] + by[axis]) / GRID) * GRID - frame[axis];
		return { x: at("x"), y: at("y") };
	};

	const onPointerDown = (event: React.PointerEvent) => {
		typedAway.clear();
		if (!page || !shown) return;
		const node = event.target as Element;
		if (foreign(event)) return;
		const point = toPage(event);
		if (event.button === 1 || (event.button === 0 && space)) {
			event.preventDefault();
			root.current!.setPointerCapture(event.pointerId);
			drag.current = { kind: "pan", x: event.clientX, y: event.clientY };
			return;
		}
		if (event.button !== 0) return;
		const handle = node.closest<SVGElement>("[data-handle]")?.dataset.handle;
		const dot = node.closest<SVGElement>("[data-connect]")?.dataset.connect;
		root.current!.setPointerCapture(event.pointerId);
		const reach = REACH_PX * px;
		const hit = elementAt(shown, theme, point, reach);
		if (!handle && !dot && !drawing && editing && hit?.el.id === editing.id) {
			event.preventDefault();
			const offset = offsetIn(editing.id, point);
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
		root.current!.focus({ preventScroll: true });
		if (dot && hover && !readOnly) {
			drag.current = { kind: "connect", from: { el: hover, port: null }, start: point, side: dot as Side, moved: false };
			return;
		}
		if (drawing) {
			drag.current = { kind: "connect", from: attachAt(page, point, PORT_PX * px), start: point, side: null, moved: false };
			return;
		}
		if (handle && !readOnly) {
			const edge = page.elements.find((el): el is EdgeElement => el.id === selected[0] && el.type === "edge");
			if (edge && (handle === "from" || handle === "to")) drag.current = { kind: "end", id: edge.id, end: handle, moved: false };
			else if (edge && /^(bend|part)/.test(handle)) {
				const at = Number(handle.slice(4));
				const fresh = handle.startsWith("part");
				drag.current = { kind: "bend", id: edge.id, index: fresh ? bendsBefore(edge, at) : at, fresh, start: point, moved: false };
			} else {
				const nodes = boxesOf(page, selected);
				const [one] = nodes;
				if (!one) return;
				const box: Placed =
					nodes.length === 1 ? { x: one.x, y: one.y, w: one.w, h: one.h, rot: one.rot } : { ...unionBounds(nodes.map(bounds)), rot: 0 };
				if (handle === "rotate") drag.current = { kind: "rotate", box, from: angleAt(point, box), nodes };
				else drag.current = { kind: "resize", start: point, handle: handle as Handle, box, nodes };
			}
			return;
		}
		if (!hit) {
			inside.current = null;
			view.set({ painter: null });
			drag.current = { kind: "marquee", start: point, keep: event.shiftKey ? selected : [] };
			if (!event.shiftKey) view.select([]);
			return;
		}
		if (painter) {
			view.paint([hit.el.id]);
			if (!event.shiftKey) view.set({ painter: null });
			return;
		}
		if (inside.current && !withInside(page, [inside.current]).has(hit.el.id)) inside.current = null;
		const id = rootOf(page, hit.el.id, inside.current);
		if (event.shiftKey || (MAC ? event.metaKey : event.ctrlKey)) {
			view.select(selected.includes(id) ? selected.filter((entry) => entry !== id) : [...selected, id]);
			return;
		}
		const already = selected.includes(id);
		const ids = already ? selected : [id];
		if (!already) view.select(ids);
		if (readOnly) return;
		if (hit.el.type === "edge" && ids.length === 1 && ids[0] === hit.el.id) {
			const edge = hit.el;
			if (hit.label) {
				const { box } = layoutLabel(edge, theme)!;
				const middle = centreOf(box);
				drag.current = { kind: "label", id: edge.id, grab: { x: point.x - middle.x, y: point.y - middle.y }, start: point, moved: false };
				return;
			}
			// A line that is held by something bends where it is pulled. A free one moves as a whole.
			if (edge.from || edge.to) {
				const { segment } = project(edge.points, point);
				drag.current = { kind: "bend", id: edge.id, index: bendsBefore(edge, segment), fresh: true, start: point, moved: false };
				return;
			}
		}
		drag.current = {
			kind: "move",
			start: point,
			ids,
			moved: false,
			click: already ? hit.el.id : null,
			copy: event.altKey,
			by: { x: 0, y: 0 },
		};
	};

	/** What the pointer does at its place. A drag calls it again when the view pans below a pointer that rests. */
	const follow = (event: React.PointerEvent) => {
		const now = drag.current;
		if (!page || !shown) return;
		const point = toPage(event);
		if (!now) {
			if (readOnly || editing || painter) return setHover(null);
			// The dots lie outside of the shape, so it stays the one until the pointer is well away from it.
			const el = page.elements.find((entry): entry is NodeElement => entry.id === hover && entry.type === "node");
			const room = (DOT_PX + 8) * px;
			const at = el && toLocal(point, el);
			const near = el && at && at.x > -room && at.y > -room && at.x < el.w + room && at.y < el.h + room;
			const hit = elementAt(page, theme, point, 0)?.el;
			const over = hit?.type === "node" ? hit : null;
			// Inside of a container only its edge asks for the dots.
			const next = over && (!over.container || over.id === hover) ? over : near ? el : over;
			if ((next?.id ?? null) !== hover) setHover(next?.id ?? null);
			return;
		}
		const free = MAC ? event.metaKey : event.ctrlKey;
		const reach = free ? 0 : SNAP_PX * px;
		if (now.kind === "pan") {
			view.pan(event.clientX - now.x, event.clientY - now.y);
			Object.assign(now, { x: event.clientX, y: event.clientY });
			return;
		}
		if (now.kind === "text") {
			const offset = editing && offsetIn(editing.id, point);
			const session = view.textSession;
			if (typeof offset === "number" && session && offset !== session.state.range.head)
				session.select({ anchor: session.state.range.anchor, head: offset });
			return;
		}
		if (now.kind === "marquee") {
			const box = marqueeBox(point, now.start);
			for (const [key, value] of Object.entries({ x: box.x, y: box.y, width: box.w, height: box.h, visibility: "visible" }))
				marquee.current?.setAttribute(key, String(value));
			// A container counts only when it is inside as a whole: one draws the frame within it.
			const whole = (a: Box): boolean => a.x >= box.x && a.y >= box.y && a.x + a.w <= box.x + box.w && a.y + a.h <= box.y + box.h;
			const found = page.elements
				.filter((el) => el.type !== "group" && (el.type === "edge" || el.container ? whole(boxOf(el)) : overlaps(boxOf(el), box)))
				.map((el) => rootOf(page, el.id, null));
			const next = [...new Set([...now.keep, ...found])];
			if (next.join() !== view.get().selected.join()) view.select(next);
			return;
		}
		if (now.kind === "resize") {
			const { box, handle, nodes } = now;
			const image = nodes.length === 1 && (nodes[0]!.shape === "image" || nodes[0]!.shape === "icon");
			const way = { x: point.x - now.start.x, y: point.y - now.start.y };
			if (view.get().grid && !free && box.rot === 0) {
				const edge = handlePoint(handle, box);
				if (/[we]/.test(handle)) way.x = Math.round((edge.x + way.x) / GRID) * GRID - edge.x;
				if (/[ns]/.test(handle)) way.y = Math.round((edge.y + way.y) / GRID) * GRID - edge.y;
			}
			const made = resizeGesture(
				box,
				handle,
				way,
				{
					others: others(
						withInside(
							page,
							nodes.map((el) => el.id),
						),
					),
					page: null,
					reach,
				},
				{
					ratio: event.shiftKey !== (image && handle.length === 2),
					centred: event.altKey,
					single: nodes.length === 1,
				},
			);
			view.set({ preview: new Map(nodes.map((el) => [el.id, { box: made.box(el) }])), guides: made.guides });
			return;
		}
		if (now.kind === "rotate") {
			const first = now.nodes.length === 1 ? now.nodes[0]!.rot : 0;
			const made = rotateGesture(now.box, angleAt(point, now.box) - now.from, first, { steps: event.shiftKey, free });
			view.set({ preview: new Map(now.nodes.map((el) => [el.id, { box: made.box(el) }])) });
			return;
		}
		if (now.kind !== "move" && !now.moved) {
			const start = "start" in now ? now.start : null;
			if (start && Math.hypot(point.x - start.x, point.y - start.y) * k < 3) return;
			now.moved = true;
		}
		if (now.kind === "move") {
			const way = { x: point.x - now.start.x, y: point.y - now.start.y };
			if (!now.moved && Math.hypot(way.x, way.y) * k < 3) return;
			now.moved = true;
			const moving = withInside(page, now.ids);
			const items = page.elements.filter((el) => now.ids.includes(el.id)).map((el): Placed => ({ ...boxOf(el), rot: 0 }));
			const made = moveGesture(items, way, { others: others(now.copy ? new Set() : moving), page: null, reach }, { shift: event.shiftKey });
			const axes = event.shiftKey ? (Math.abs(way.x) > Math.abs(way.y) ? { x: way.x, y: 0 } : { x: 0, y: way.y }) : way;
			now.by = free ? made.point({ x: 0, y: 0 }) : onGrid(made, unionBounds(items), axes);
			const shapes = page.elements.some((el) => now.ids.includes(el.id) && el.type !== "edge");
			view.set({
				preview: moveChanges(page, now.ids, now.by),
				guides: made.guides,
				target: shapes ? view.containerAt(point, moving) : null,
			});
			return;
		}
		const snapped = (at: Point): Point =>
			view.get().grid && !free ? { x: Math.round(at.x / GRID) * GRID, y: Math.round(at.y / GRID) * GRID } : at;
		if (now.kind === "connect") {
			const to = free ? null : attachAt(page, point, PORT_PX * px);
			const p2 = to ? point : event.shiftKey ? straighten(point, now.start) : snapped(point);
			view.set({ draft: { from: now.from, to, p1: now.from ? now.start : snapped(now.start), p2 }, target: to?.el ?? null });
			return;
		}
		const edge = page.elements.find((el): el is EdgeElement => el.id === now.id && el.type === "edge");
		if (!edge) return;
		let change: Change;
		if (now.kind === "end") {
			const to = free ? null : attachAt(page, point, PORT_PX * px);
			const fixed = now.end === "from" ? edge.points.at(-1)! : edge.points[0]!;
			const place = to ? point : event.shiftKey ? straighten(point, fixed) : snapped(point);
			change = now.end === "from" ? { from: to, p1: place } : { to, p2: place };
			view.set({ target: to?.el ?? null });
		} else if (now.kind === "bend") {
			const bends: Point[] = edge.bends.map(({ x, y }) => ({ x, y }));
			bends.splice(now.index, now.fresh ? 0 : 1, snapped(point));
			// A bend that is dropped on a shape at one of the ends goes away.
			const at = (end: EdgeEnd | null) => page.elements.find((el): el is NodeElement => el.id === end?.el && el.type === "node") ?? null;
			const kept = bendsInUse({ ...edge, bends: bends.map((p, i) => ({ ...p, id: String(i), order: "" })) }, at(edge.from), at(edge.to));
			change = { bends: kept };
		} else {
			const live = shown.elements.find((el): el is EdgeElement => el.id === now.id && el.type === "edge")!;
			const { at, off } = project(courseOf(live), { x: point.x - now.grab.x, y: point.y - now.grab.y });
			change = { labelAt: Math.abs(at - 0.5) < 0.02 && !free ? 0.5 : at, labelOff: Math.abs(off) < 8 && !free ? 0 : off };
		}
		view.set({ preview: new Map([[now.id, change]]) });
	};

	// A drag near the edge of the canvas, or beyond it, pans the view and goes on by itself.
	const resting = useRef<React.PointerEvent | null>(null);
	const frame = useRef(0);
	/** Pixels per second by which the edge pulls the view now, or null. */
	const pull = (event: React.PointerEvent): Point | null => {
		const now = drag.current;
		if (!now || now.kind === "pan" || now.kind === "text" || now.kind === "rotate") return null;
		// A click near the edge is not a drag yet.
		if ("moved" in now) {
			if (!now.moved) return null;
		} else {
			const point = toPage(event);
			if (Math.hypot(point.x - now.start.x, point.y - now.start.y) * k < 3) return null;
		}
		const rect = root.current!.getBoundingClientRect();
		if (rect.width === 0 || rect.height === 0) return null;
		const speed = (past: number): number => Math.max(-MAX_PULL, Math.min(MAX_PULL, past * PULL));
		const by = { x: speed(pastEdge(event.clientX - rect.left, rect.width)), y: speed(pastEdge(event.clientY - rect.top, rect.height)) };
		return by.x === 0 && by.y === 0 ? null : by;
	};
	/** Pans for the time that has passed, and answers whether to go on. */
	const drift = (ms: number): boolean => {
		const event = resting.current;
		const by = event && pull(event);
		if (!by) return false;
		view.pan((-by.x * ms) / 1000, (-by.y * ms) / 1000);
		follow(event);
		return true;
	};
	const drifting = useRef(drift);
	useLayoutEffect(() => {
		drifting.current = drift;
	});
	const onPointerMove = (event: React.PointerEvent) => {
		follow(event);
		resting.current = event;
		if (frame.current !== 0 || !pull(event)) return;
		let last: number | null = null;
		const tick = (time: number) => {
			frame.current = 0;
			// A tab that was in the background does not jump.
			const ms = last === null ? 16 : Math.min(50, time - last);
			last = time;
			if (drifting.current(ms)) frame.current = requestAnimationFrame(tick);
		};
		frame.current = requestAnimationFrame(tick);
	};
	const stopDrift = useCallback(() => {
		cancelAnimationFrame(frame.current);
		frame.current = 0;
		resting.current = null;
	}, []);
	useEffect(() => stopDrift, [stopDrift]);

	const onPointerUp = (event: React.PointerEvent) => {
		stopDrift();
		const now = drag.current;
		drag.current = null;
		// Once this event is dealt with, which still needs the view of the drag.
		queueMicrotask(() => remeasure.current());
		marquee.current?.setAttribute("visibility", "hidden");
		if (!now || !page) return;
		const { preview: changes, draft: line, target: into } = view.get();
		if (now.kind === "connect") {
			view.set({ draft: null, drawing: false, target: null });
			const from = now.from && page.elements.find((el): el is NodeElement => el.id === now.from!.el && el.type === "node");
			if (now.side && from && (!now.moved || !line?.to)) {
				// A dot makes the next shape: where the line was dropped, or right beside this one after a click.
				const [fx, fy, dx, dy] = SIDES[now.side];
				const beside = fromLocal({ x: fx * from.w + dx * (60 + from.w / 2), y: fy * from.h + dy * (50 + from.h / 2) }, from);
				view.extend(from, now.moved ? line!.p2 : beside);
				setHover(null);
			} else if (now.moved && line) view.connect(line.from, line.to, line.p1, line.p2);
			return;
		}
		if (now.kind === "move") {
			if (!now.moved) {
				// A click on what was already selected goes one step in: to a member of the group, or into the text.
				if (!now.click) return;
				if (now.ids.length > 1) view.select([rootOf(page, now.click, inside.current)]);
				else if (now.ids[0] === now.click) startText(now.click, toPage(event));
				return;
			}
			if (now.copy) {
				view.set({ preview: null, guides: [], target: null });
				view.duplicate(now.ids, now.by);
			} else if (changes) view.commit(changes, { moved: { ids: now.ids, by: now.by }, into });
			return;
		}
		if ("moved" in now && !now.moved) return;
		if (changes) view.commit(changes);
	};
	const cancelDrag = useCallback((): boolean => {
		stopDrift();
		if (!drag.current) return false;
		drag.current = null;
		queueMicrotask(() => remeasure.current());
		view.set({ preview: null, guides: [], draft: null, target: null });
		marquee.current?.setAttribute("visibility", "hidden");
		return true;
	}, [view, stopDrift]);
	// The server can refuse the document at any moment. What was begun ends then, and writes nothing.
	useLayoutEffect(() => {
		if (!readOnly) return;
		cancelDrag();
		view.set({ drawing: false, painter: null, editing: null, text: null });
	}, [readOnly, view, cancelDrag]);
	const onDoubleClick = (event: React.MouseEvent) => {
		if (!page || readOnly || foreign(event) || (event.target as Element).closest("[data-connect]")) return;
		const point = toPage(event);
		if (editing) {
			const session = view.textSession;
			const offset = offsetIn(editing.id, point);
			if (!session || offset === null) return;
			const word = [...new Intl.Segmenter(undefined, { granularity: "word" }).segment(session.state.text)].find(
				(part) => offset >= part.index && offset < part.index + part.segment.length,
			);
			if (!word) return;
			view.clicked = { anchor: word.index, head: word.index + word.segment.length };
			session.select(view.clicked);
			return;
		}
		const handle = (event.target as Element).closest<SVGElement>("[data-handle]")?.dataset.handle;
		if (handle?.startsWith("bend")) {
			const edge = page.elements.find((el): el is EdgeElement => el.id === selected[0] && el.type === "edge");
			if (edge) view.commit(new Map([[edge.id, { bends: edge.bends.filter((_, i) => i !== Number(handle.slice(4))) }]]));
			return;
		}
		const hit = elementAt(page, theme, point, REACH_PX * px)?.el;
		if (!hit) return view.insertText(undefined, point);
		const id = rootOf(page, hit.id, inside.current);
		if (id !== hit.id) {
			inside.current = id;
			view.select([rootOf(page, hit.id, id)]);
		} else if (hit.type === "node" && hit.container && !isTitle(hit, point)) view.insertText(undefined, point);
		else startText(hit.id, point);
	};
	const isTitle = (el: NodeElement, point: Point): boolean => toLocal(point, el).y < 36 || (el.h < 80 && isEmptyRich(el.text));

	// Keyboard ---------------------------------------------------------------------------------------------------

	const sharedKey = (event: React.KeyboardEvent): boolean => {
		if (!(MAC ? event.metaKey : event.ctrlKey)) return false;
		const key = event.key.toLowerCase();
		if (!readOnly && key === "z" && !event.altKey) return (event.shiftKey ? view.undo.redo() : view.undo.undo(), true);
		if (!readOnly && key === "y" && !MAC) return (view.undo.redo(), true);
		if (key === "=" || key === "+") return (zoomStep(view, 1), true);
		if (key === "-") return (zoomStep(view, -1), true);
		if (key === "0" && !event.altKey) return (view.showAll(), true);
		return false;
	};
	const onKeyDown = (event: React.KeyboardEvent) => {
		if (event.target !== root.current && event.target !== view.standby) return;
		if (typedAway.swallows(event, selected)) return;
		const command = MAC ? event.metaKey : event.ctrlKey;
		const { key } = event;
		const lower = key.toLowerCase();
		const run = (): boolean => {
			if (key === " ") return (setSpace(true), true);
			if (key === "Escape") {
				if (cancelDrag()) return true;
				if (drawing || painter) return (view.set({ drawing: false, painter: null }), true);
				if (selected.length === 0) return false;
				// Out of a group first, and then to nothing.
				const up = inside.current;
				inside.current = null;
				return (view.select(up ? [up] : []), true);
			}
			if (command && lower === "a") return (view.select(page?.elements.filter((el) => el.parent === null).map((el) => el.id) ?? []), true);
			if (key === "Tab" && page && page.elements.length > 0) {
				const list = page.elements.filter((el) => el.type !== "group");
				const next = list.findIndex((el) => el.id === selected[0]) + (event.shiftKey ? -1 : 1);
				// Past the last one the focus moves on, so that the keyboard is never trapped here.
				if (selected.length > 0 && !list[next]) return (view.select([]), false);
				const el = (list[next] ?? list.at(event.shiftKey ? -1 : 0))!;
				view.select([el.id]);
				return (view.reveal(boxOf(el)), true);
			}
			if (key.startsWith("Arrow") && selected.length === 0 && !command) {
				view.pan(key === "ArrowLeft" ? 40 : key === "ArrowRight" ? -40 : 0, key === "ArrowUp" ? 40 : key === "ArrowDown" ? -40 : 0);
				return true;
			}
			if (sharedKey(event)) return true;
			if (readOnly) return false;
			if (key.startsWith("Arrow") && !command) {
				const step = event.shiftKey ? GRID : 1;
				return (
					view.nudge(
						key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0,
						key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0,
					),
					true
				);
			}
			if ((key === "Delete" || key === "Backspace") && selected.length > 0) return (view.deleteSelected(), true);
			if (command && lower === "d") return (view.duplicate(selected, { x: 20, y: 20 }), true);
			if (command && lower === "g") {
				if (event.shiftKey) return (view.ungroup(), true);
				const problem = view.group();
				if (problem) shell.notify(problem, "info");
				return true;
			}
			if (command && event.shiftKey && (event.code === "BracketRight" || event.code === "BracketLeft"))
				return (view.stack(event.code === "BracketRight" ? "front" : "back"), true);
			if (selected.length === 1 && (key === "Enter" || key === "F2") && !command) return (view.edit({ id: selected[0]! }, "all"), true);
			return false;
		};
		if (run()) event.preventDefault();
	};

	const failed = (error: unknown): void => void shell.notify(messageOf(error), "error");
	useCanvasClipboard(root, {
		ignore: (element) => element.closest("[role=toolbar],[data-diagram-zoom],[data-diagram-mark]") !== null,
		copy(data, cut) {
			if (!view.copy(data)) return false;
			if (!cut || readOnly) return true;
			if (editing) view.textSession?.insert("");
			else view.deleteSelected();
			return true;
		},
		paste(data) {
			if (readOnly) return false;
			view.paste(data).catch((error: unknown) => shell.notify(`Pasting failed: ${messageOf(error)}`, "error"));
			return true;
		},
	});
	const drop = (event: React.DragEvent) => {
		const file = [...event.dataTransfer.files].find((entry) => entry.type.startsWith("image/"));
		if (!file || readOnly) return;
		event.preventDefault();
		view.insertImage(file, toPage(event)).catch(failed);
	};

	const picked = shown?.elements.filter((el) => selected.includes(el.id)) ?? [];
	const hovered =
		hover && !preview && !draft && !drawing && !editing && !readOnly
			? shown?.elements.find((el): el is NodeElement => el.id === hover && el.type === "node")
			: undefined;
	const [single] = selected.length === 1 ? picked : [];
	const writing = editing ?? (waitsForText && single && holdsText(single) ? { id: single.id } : null);
	const active = writing ? shown?.elements.find((el) => el.id === writing.id) : undefined;
	const field = active && active.type !== "group" ? textPlace(active, theme) : null;
	const held = draft || preview ? shown?.elements.find((el): el is NodeElement => el.id === target && el.type === "node") : undefined;
	const attaching = draft !== null || drag.current?.kind === "end";
	// The dots of the grid never come closer than 8 pixels.
	let cell = GRID * k;
	while (cell < 8) cell *= 2;
	return (
		<div
			ref={root}
			role="application"
			aria-label={`Diagram, ${page?.name || "page"}`}
			// biome-ignore lint/a11y/noNoninteractiveTabindex: the canvas takes the keyboard for moving, copying, and typing
			tabIndex={0}
			className="relative min-h-0 flex-1 overflow-clip bg-page outline-none select-none"
			style={{
				...(dark ? { backgroundColor: darkInk(theme.colors.bg) } : { backgroundColor: theme.colors.bg }),
				...(state.grid
					? {
							backgroundImage: `radial-gradient(circle, ${dark ? "#ffffff2e" : "#0000002e"} 1px, transparent 1px)`,
							backgroundSize: `${cell}px ${cell}px`,
							backgroundPosition: `${port.x - cell / 2}px ${port.y - cell / 2}px`,
						}
					: {}),
			}}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={onPointerUp}
			onPointerCancel={cancelDrag}
			onPointerLeave={() => {
				if (!drag.current) setHover(null);
				shell.highlightPlace?.();
			}}
			onPointerOver={(e) => {
				const el = (e.target as Element).closest<SVGElement>("[data-el]")?.dataset.el;
				shell.highlightPlace?.(
					el ? shell.changes.find((c) => c.part && (c.anchor.data as { el?: string }).el === el)?.part?.key : undefined,
				);
			}}
			onDoubleClick={onDoubleClick}
			onDragOver={(event) => event.dataTransfer.types.includes("Files") && event.preventDefault()}
			onDrop={drop}
			onKeyDownCapture={(event) => !isComposing(event) && (event.metaKey || event.ctrlKey) && report.flush()}
			onKeyDown={onKeyDown}
			onFocus={(event) => event.target === root.current && view.standby?.focus({ preventScroll: true })}
			onKeyUp={(event) => event.key === " " && setSpace(false)}
			onBlur={() => setSpace(false)}
			data-diagram-canvas=""
			data-own-ground={dark ? undefined : ""}
			data-mode={space ? "pan" : drawing ? "line" : painter ? "paint" : undefined}
		>
			<svg className="absolute inset-0 size-full" role="img" aria-label="Figure">
				<g transform={`translate(${port.x} ${port.y}) scale(${k})`} data-diagram-figure="">
					{shown && <Figure elements={shown.elements} theme={theme} assets={state.assets} dark={dark} />}
				</g>
			</svg>
			{shown && (
				<ProposedMarks
					host={root}
					changes={shell.changes}
					selected={selected}
					id={shown.id}
					x={port.x}
					y={port.y}
					k={port.k}
					boxes={() =>
						new Map(
							shown.elements.map((el) => [
								el.id,
								el.type === "edge" ? { line: () => edgePath(el, layoutLabel(el, theme)?.gap ?? null) } : boxOf(el),
							]),
						)
					}
				/>
			)}
			{shown && <Marks view={view} shell={shell} page={shown} theme={theme} />}
			<svg className="pointer-events-none absolute inset-0 size-full" aria-hidden="true">
				<g transform={`translate(${port.x} ${port.y}) scale(${k})`}>
					{guides.map((guide) => (
						<GuideLine key={`${guide.axis}:${guide.at}:${guide.from}`} guide={guide} px={px} />
					))}
					{held && <Target el={held} px={px} ports={attaching} />}
					{picked.length > 0 && shown && (
						<SelectionFrame picked={picked} page={shown} theme={theme} px={px} readOnly={readOnly} editing={editing !== null} />
					)}
					{hovered && <Dots el={hovered} px={px} />}
					<rect ref={marquee} visibility="hidden" className="fill-(--diagram-select-wash) stroke-(--diagram-select)" strokeWidth={px} />
				</g>
			</svg>
			{writing && active && active.type !== "group" && !readOnly && (
				<div className="pointer-events-none absolute size-px" style={{ left: port.x, top: port.y }}>
					<TextField
						key={`${writing.id}:${round}`}
						host={view}
						standby={!editing}
						onWake={() => view.set({ editing: writing })}
						textKey={writing.id}
						ytext={() => view.textOf(writing.id)}
						el={field?.box ?? { x: 0, y: 0, w: 0, h: 0, rot: 0 }}
						place={field?.place ?? null}
						style={active.style}
						theme={theme}
						scale={k}
						tint={dark ? darkInk : undefined}
						label={active.type === "edge" ? "Label of the line" : "Text in the shape"}
						onKeyDown={(event) => sharedKey(event) && event.preventDefault()}
						reveal={(mark) => {
							const [at, area] = [mark.getBoundingClientRect(), root.current!.getBoundingClientRect()];
							const now = view.get().port;
							view.reveal({
								x: (at.left - area.left - now.x) / now.k,
								y: (at.top - area.top - now.y) / now.k,
								w: at.width / now.k,
								h: at.height / now.k,
							});
						}}
					/>
				</div>
			)}
			{shown?.elements.length === 0 && !readOnly && (
				<p
					className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 px-6 text-center text-[13px] text-muted"
					data-diagram-empty=""
				>
					{phone ? "This diagram is empty." : "Add a shape from the toolbar, or double-click to write."}
				</p>
			)}
			{!readOnly && shown && <FormatBar view={view} />}
			<ZoomControl view={view} />
		</div>
	);
}

function GuideLine({ guide, px }: { guide: Guide; px: number }) {
	const ends =
		guide.axis === "x"
			? { x1: guide.at, x2: guide.at, y1: guide.from, y2: guide.to }
			: { y1: guide.at, y2: guide.at, x1: guide.from, x2: guide.to };
	return <line {...ends} className="stroke-(--diagram-guide)" strokeWidth={(guide.gap ? 2 : 1) * px} data-diagram-guide="" />;
}

const placeOf = (el: Placed): string => `translate(${el.x} ${el.y}) rotate(${el.rot} ${el.w / 2} ${el.h / 2})`;

/** What a line would be attached to, or what would take the shapes that are dragged. */
function Target({ el, px, ports }: { el: NodeElement; px: number; ports: boolean }) {
	return (
		<g data-diagram-target={el.id}>
			<rect
				transform={placeOf(el)}
				width={el.w}
				height={el.h}
				className="fill-(--diagram-select-target) stroke-(--diagram-select)"
				strokeWidth={2 * px}
			/>
			{ports &&
				PORTS.map((port) => {
					const at = touchAt(el, port);
					return <circle key={port.join()} cx={at.x} cy={at.y} r={2.5 * px} className="fill-(--diagram-select)" />;
				})}
		</g>
	);
}

/** Dots around a shape: pulling one draws a line, and a click on one makes the next shape. */
function Dots({ el, px }: { el: NodeElement; px: number }) {
	return (Object.keys(SIDES) as Side[]).map((side) => {
		const [fx, fy, dx, dy] = SIDES[side];
		const at = fromLocal({ x: fx * el.w + dx * DOT_PX * px, y: fy * el.h + dy * DOT_PX * px }, el);
		return (
			<g key={side} className="group/dot pointer-events-auto cursor-crosshair" data-connect={side}>
				<circle cx={at.x} cy={at.y} r={9 * px} className="fill-transparent" />
				<circle
					cx={at.x}
					cy={at.y}
					r={4.5 * px}
					className="fill-(--diagram-select-rest) stroke-(--diagram-handle-rest) group-hover/dot:fill-(--diagram-select) group-hover/dot:stroke-white"
					strokeWidth={1.25 * px}
				/>
			</g>
		);
	});
}

/** Outline and handles of what is selected. */
function SelectionFrame({
	picked,
	page,
	theme,
	px,
	readOnly,
	editing,
}: {
	picked: DiagramElement[];
	page: Page;
	theme: Parameters<typeof layoutLabel>[1];
	px: number;
	readOnly: boolean;
	editing: boolean;
}) {
	const only = picked.length === 1 ? picked[0]! : null;
	const stroke = { className: "fill-none stroke-(--diagram-select)", strokeWidth: 1.5 * px };
	const knob = (name: string, at: Point, cursor: string, kind: "square" | "round" | "faint" = "square") => {
		const size = kind === "faint" ? 7 : 9;
		return (
			<rect
				key={name}
				data-handle={name}
				x={at.x - (size / 2) * px}
				y={at.y - (size / 2) * px}
				width={size * px}
				height={size * px}
				rx={(kind === "square" ? 2 : size / 2) * px}
				className={`pointer-events-auto stroke-(--diagram-select) ${kind === "faint" ? "fill-(--diagram-handle-rest) stroke-(--diagram-select-rest) hover:fill-white hover:stroke-(--diagram-select)" : "fill-white"}`}
				strokeWidth={1.25 * px}
				style={{ cursor }}
			/>
		);
	};
	if (only?.type === "edge") {
		const [first, last] = [only.points[0], only.points.at(-1)];
		if (!first || !last) return null;
		const isBend = (p: Point): boolean => only.bends.some((bend) => Math.hypot(bend.x - p.x, bend.y - p.y) < 0.5);
		const isLive = (bend: Point): boolean => only.points.some((p) => Math.hypot(bend.x - p.x, bend.y - p.y) < 0.5);
		const label = layoutLabel(only, theme);
		return (
			<g data-diagram-selection="">
				<path d={edgePath(only, label?.gap ?? null)} {...stroke} />
				{!readOnly && !editing && (
					<>
						{only.points.slice(1).map((q, i) => {
							const p = only.points[i]!;
							// Short pieces have no room for a handle between those of their ends, and the label keeps its own place.
							const middle = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
							if (Math.hypot(q.x - p.x, q.y - p.y) < 28 * px || (label && overlaps(label.box, { ...middle, w: 0.01, h: 0.01 })))
								return null;
							return knob(
								`part${i}`,
								middle,
								isBend(p) && isBend(q) ? "move" : p.x === q.x ? "ew-resize" : p.y === q.y ? "ns-resize" : "move",
								"faint",
							);
						})}
						{only.bends.map((bend, i) => isLive(bend) && knob(`bend${i}`, bend, "move", "round"))}
						{knob("from", first, "move", "round")}
						{knob("to", last, "move", "round")}
					</>
				)}
			</g>
		);
	}
	const nodes = boxesOf(
		page,
		picked.map((el) => el.id),
	);
	const box: Placed = only?.type === "node" ? only : { ...unionBounds((nodes.length > 0 ? nodes : picked).map(boxOf)), rot: 0 };
	const local = { x: 0, y: 0, w: box.w, h: box.h };
	const small = Math.min(box.w, box.h) / px < 28;
	// The shell puts its box above the selection or below it, so the sides are free.
	const turn = { x: box.w + DOT_PX * px, y: 2 * px };
	const group = only?.type === "group";
	return (
		<g data-diagram-selection="">
			{!only &&
				picked.map((el) =>
					el.type === "edge" ? (
						<path key={el.id} d={edgePath(el, layoutLabel(el, theme)?.gap ?? null)} {...stroke} />
					) : (
						<rect
							key={el.id}
							transform={placeOf(el.type === "node" ? el : { ...el, rot: 0 })}
							width={el.w}
							height={el.h}
							{...stroke}
							strokeWidth={px}
						/>
					),
				)}
			{(only || nodes.length > 0) && (
				<g transform={placeOf(box)}>
					<rect width={box.w} height={box.h} {...stroke} strokeDasharray={editing || group || !only ? `${4 * px} ${3 * px}` : undefined} />
					{!readOnly && !editing && nodes.length > 0 && (
						<>
							{knob("rotate", turn, "grab", "round")}
							{HANDLES.filter((handle) => !small || handle.length === 2).map((handle) =>
								knob(handle, handlePoint(handle, local), cursorOf(handle, box.rot)),
							)}
						</>
					)}
				</g>
			)}
		</g>
	);
}
const CURSORS = ["ns-resize", "nesw-resize", "ew-resize", "nwse-resize"];
const cursorOf = (handle: Handle, rot: number): string =>
	CURSORS[Math.round(({ n: 0, ne: 45, e: 90, se: 135, s: 180, sw: 225, w: 270, nw: 315 }[handle] + rot) / 45) % 4]!;

/** Comments, and changes by agents that nobody has looked at. */
function Marks({
	view,
	shell,
	page,
	theme,
}: {
	view: DiagramView;
	shell: ModeProps["shell"];
	/** As it is shown. Every edit makes another one, and the places of the marks come from it alone. */
	page: Page;
	theme: DiagramTheme;
}) {
	const { port } = useZustand(view.store);
	const seen = new Set<string>();
	const slots = new Map<string, number>();
	const mark = (
		key: string,
		id: string,
		kind: "thread" | "change",
		anchor: DocAnchor,
		active: boolean,
		onClick: () => void,
		dot = true,
	) => {
		const box = placeOnPage(page, theme, view.session.doc, anchor);
		if (!box) return null;
		// Leave the top-right resize handle usable. A comment and a
		// change on this same shape must also have distinct hit targets.
		const corner = Math.round((box.x + box.w) * port.k) + ":" + Math.round(box.y * port.k);
		const slot = slots.get(corner) ?? 0;
		if (dot) slots.set(corner, slot + 1);
		const look =
			kind === "change"
				? active
					? "outline-2 outline-green-glyph"
					: "outline-1 outline-green-glyph/60"
				: active
					? "bg-yellow-glyph/30"
					: "bg-yellow-glyph/15";
		return (
			<div
				key={key}
				className={`pointer-events-none absolute rounded-[4px] ${look}`}
				style={{
					left: port.x + box.x * port.k - 2,
					top: port.y + box.y * port.k - 2,
					width: box.w * port.k + 4,
					height: box.h * port.k + 4,
				}}
				data-diagram-mark={kind}
				data-doc-change={kind === "change" ? id : undefined}
				data-doc-thread={kind === "thread" ? id : undefined}
			>
				{dot && (
					<Pressable
						type="button"
						tabIndex={-1}
						aria-label={kind === "thread" ? "Open comment" : "Open agent change"}
						style={{ marginRight: slot * 16 }}
						className={`pointer-events-auto absolute -top-5 -right-2 size-3.5 cursor-pointer rounded-full border-2 border-white ${kind === "thread" ? "bg-yellow-glyph" : "bg-green-glyph"}`}
						onClick={onClick}
					/>
				)}
			</div>
		);
	};
	return (
		<>
			{shell.changes
				.filter((entry) => !entry.proposed)
				.map((entry, i) => {
					// One change can touch the whole figure. Until it is opened, it frames shapes only and has one dot.
					const first = !seen.has(entry.id);
					seen.add(entry.id);
					const id = (entry.anchor.data as { el?: string }).el;
					const el = page.elements.find((other) => other.id === id);
					if (!entry.active && !first && (el?.type !== "node" || el.container)) return null;
					return mark(`c:${entry.id}:${i}`, entry.id, "change", entry.anchor, entry.active, () => shell.activateChange(entry.id), first);
				})}
			{shell.threads.map((entry) =>
				mark(`t:${entry.id}`, entry.id, "thread", entry.anchor, entry.active, () => shell.activateThread(entry.id)),
			)}
		</>
	);
}
