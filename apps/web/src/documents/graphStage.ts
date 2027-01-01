/** A graph on a canvas, outside of React: where it is looked at from, the pointer, and a picture for each step of the layout. */
import type { Point } from "@pika/docs-canvas";
import {
	type CameraState,
	drawGraph,
	fitBounds,
	GRAPH_THEMES,
	type GraphFigure,
	type GraphLayoutFrame,
	type GraphTheme,
	type GraphView,
	graphFigure,
	hitTestNode,
	panCamera,
	screenToWorld,
	type Viewport,
	worldToScreen,
	zoomCameraAt,
} from "@pika/docs-canvas/graph";
import type { Theme } from "../lib/theme";
import { keepGraph, keptGraph, type LayoutRunner, startLayout } from "./graphLayout";
import type { LibraryGraph } from "./graphModel";

/** A press that moves less than this is a click. */
const DRAG_PX = 4;
/** A node is hit this far beside it, too. */
const HIT_PX = 4;
/** Around a graph that is shown whole: its labels need room. */
const FIT_PADDING = 48;
const ZOOM_STEP = 1.35;
/** A node that is looked for is not shown smaller than this. */
const READABLE_ZOOM = 0.7;
const EMPTY = new Float32Array();

export interface StageEvents {
	select(key: string | null): void;
	/** Pressed twice. `at` is where the node is on the screen. */
	open(key: string, at: DOMRect): void;
	/** The owner has put a node somewhere, or let it go. */
	pinned(keys: ReadonlySet<string>): void;
}
export interface Shown {
	view: GraphView;
	/** What was asked for. With another one, the whole of what is found comes into view. */
	scope: string;
	selected: string | null;
	center?: string | undefined;
}

const hasSame = (known: { size: number; has(key: string): boolean }, keys: readonly string[]): boolean =>
	known.size === keys.length && keys.every((key) => known.has(key));

/** The colours of the page as they are now. What floats has a ground of its own. */
function themeOf(canvas: HTMLElement, theme: Theme, ground: "page" | "float"): GraphTheme {
	const style = getComputedStyle(canvas);
	const known = GRAPH_THEMES[theme];
	const of = (token: string, fallback: string) => style.getPropertyValue(`--color-${token}`).trim() || fallback;
	return {
		ground: of(ground, known.ground),
		node: of("soft-hover", known.node),
		nodeBorder: of("faint", known.nodeBorder),
		nodeDim: of("soft", known.nodeDim),
		nodeBorderDim: of("line-strong", known.nodeBorderDim),
		edge: of("line-strong", known.edge),
		edgeDim: of("line", known.edgeDim),
		accent: of("blue-glyph", known.accent),
		label: of("ink", known.label),
		labelDim: of("subtle", known.labelDim),
		font: known.font,
	};
}

export class GraphStage {
	readonly #canvas: HTMLCanvasElement;
	readonly #name: string;
	readonly #events: StageEvents;
	readonly #layout: LayoutRunner;
	readonly #stop = new AbortController();
	readonly #sizes: ResizeObserver;

	/** All nodes that are laid out, in the order the layout has them, and where they are. */
	#graph: LibraryGraph | undefined;
	#indexOf: ReadonlyMap<string, number> = new Map();
	#links: ReadonlySet<string> = new Set();
	#places: Float32Array = EMPTY;
	/** Places on the way to a first rest are a tangle, and are not worth keeping. */
	#hasSettled = false;
	#number = 0;
	#pins = new Map<string, Point>();

	/** Those that are drawn. */
	#shown: Shown | undefined;
	#figure: GraphFigure | undefined;
	#positions: Float32Array = EMPTY;

	#camera: CameraState = { x: 0, y: 0, zoom: 1 };
	#viewport: Viewport = { w: 0, h: 0 };
	/** The whole graph stays in view until the owner looks at a part of it. */
	#follows = true;
	#theme: GraphTheme = GRAPH_THEMES.light;
	#hovered: string | null = null;
	#press: { id: number; x: number; y: number; key: string | null; moved: boolean } | undefined;
	#frame = 0;

	constructor(canvas: HTMLCanvasElement, name: string, events: StageEvents) {
		this.#canvas = canvas;
		this.#name = name;
		this.#events = events;
		this.#layout = startLayout((frame) => this.#take(frame));
		const { signal } = this.#stop;
		canvas.addEventListener("pointerdown", (event) => this.#down(event), { signal });
		canvas.addEventListener("pointermove", (event) => this.#move(event), { signal });
		canvas.addEventListener("pointerup", (event) => this.#up(event), { signal });
		canvas.addEventListener("pointercancel", () => this.#release(), { signal });
		canvas.addEventListener("pointerleave", () => this.#hover(null), { signal });
		canvas.addEventListener("dblclick", (event) => this.#open(event), { signal });
		canvas.addEventListener("wheel", (event) => this.#wheel(event), { signal, passive: false });
		this.#sizes = new ResizeObserver(() => this.measure());
		this.#sizes.observe(canvas);
		this.measure();
	}

	dispose(): void {
		this.#stop.abort();
		this.#sizes.disconnect();
		this.#layout.stop();
		cancelAnimationFrame(this.#frame);
		this.#keep();
	}

	/** Nodes that were there before stay where they are, also those of the last time. */
	setGraph(graph: LibraryGraph): void {
		if (graph === this.#graph) return;
		// The source is a document, whose id has no line break.
		const links = new Set(graph.edges.map(({ source, target }) => `${source}\n${target}`));
		const isSame =
			this.#graph &&
			hasSame(
				this.#indexOf,
				graph.nodes.map(({ id }) => id),
			) &&
			hasSame(this.#links, [...links]);
		// An edit brings its document to the front and may give it another title. That moves nothing.
		if (isSame) return;
		if (this.#graph) this.#keep();
		else this.#pins = new Map(keptGraph(this.#name).pins);
		const { places: known } = keptGraph(this.#name);
		this.#graph = graph;
		this.#links = links;
		this.#indexOf = new Map(graph.nodes.map(({ id }, index) => [id, index]));
		// Drawn at once when every place is known, and otherwise with the first answer of the layout.
		this.#hasSettled = graph.nodes.every(({ id }) => known.has(id));
		this.#places = this.#hasSettled ? Float32Array.from(graph.nodes.flatMap(({ id }) => [known.get(id)!.x, known.get(id)!.y])) : EMPTY;
		this.#layout.send({
			op: "init",
			graph: ++this.#number,
			nodes: graph.nodes.map(({ id }) => ({ id })),
			edges: graph.edges.map(({ source, target }) => ({ source, target })),
			positions: known,
		});
		for (const [key, at] of this.#pins) {
			const index = this.#indexOf.get(key);
			if (index === undefined) this.#pins.delete(key);
			else this.#layout.send({ op: "pin", graph: this.#number, index, ...at });
		}
		this.#tellPins();
	}

	/** What is drawn: a part of the graph set before. */
	show(shown: Shown): void {
		const before = this.#shown;
		this.#shown = shown;
		if (before?.view !== shown.view) {
			this.#figure = graphFigure(shown.view);
			this.#positions = EMPTY;
		}
		if (before && before.scope !== shown.scope) this.#follows = true;
		this.#draw();
	}
	setTheme(theme: Theme, ground: "page" | "float"): void {
		this.#theme = themeOf(this.#canvas, theme, ground);
		this.#draw();
	}

	zoom(way: 1 | -1): void {
		this.#look(zoomCameraAt(this.#camera, way > 0 ? ZOOM_STEP : 1 / ZOOM_STEP, this.#viewport.w / 2, this.#viewport.h / 2, this.#viewport));
	}
	fit(): void {
		this.#follows = true;
		this.#draw();
	}
	/** Brings a node into the middle. */
	lookAt(key: string): void {
		const at = this.#placeOf(key);
		if (at) this.#look({ ...at, zoom: Math.max(this.#camera.zoom, READABLE_ZOOM) });
	}
	unpin(key: string): void {
		const index = this.#indexOf.get(key);
		if (index === undefined || !this.#pins.delete(key)) return;
		this.#layout.send({ op: "unpin", graph: this.#number, index });
		this.#tellPins();
	}
	/** Where a node is on the screen. */
	rectOf(key: string): DOMRect {
		const frame = this.#canvas.getBoundingClientRect();
		const at = this.#placeOf(key);
		const radius = (this.#figure?.radii[this.#figure.indexOf.get(key) ?? -1] ?? 0) * this.#camera.zoom;
		const { x, y } = at ? worldToScreen(this.#camera, at.x, at.y, this.#viewport) : { x: 0, y: 0 };
		return new DOMRect(frame.left + x - radius, frame.top + y - radius, 2 * radius, 2 * radius);
	}

	measure(): void {
		const { clientWidth: w, clientHeight: h } = this.#canvas;
		if (w === this.#viewport.w && h === this.#viewport.h) return;
		this.#viewport = { w, h };
		this.#draw();
	}

	#placeOf(key: string): Point | undefined {
		const index = this.#indexOf.get(key);
		return index === undefined || this.#places.length === 0 ? undefined : { x: this.#places[2 * index]!, y: this.#places[2 * index + 1]! };
	}
	#keep(): void {
		if (!this.#hasSettled) return;
		const places = new Map(Array.from(this.#indexOf, ([key]) => [key, this.#placeOf(key)!]));
		keepGraph(this.#name, { places, pins: this.#pins });
	}
	#tellPins(): void {
		this.#events.pinned(new Set(this.#pins.keys()));
	}
	#take({ graph, positions, settled }: GraphLayoutFrame): void {
		if (graph !== this.#number) return;
		this.#places = positions;
		// An answer from before the last move of the pointer would pull the node back.
		for (const [key, at] of this.#pins) this.#put(key, at);
		if (settled) {
			this.#hasSettled = true;
			this.#keep();
		}
		this.#draw();
	}
	#put(key: string, { x, y }: Point): void {
		const index = this.#indexOf.get(key);
		if (index === undefined || this.#places.length === 0) return;
		this.#places[2 * index] = x;
		this.#places[2 * index + 1] = y;
	}

	#look(camera: CameraState): void {
		this.#follows = false;
		this.#camera = camera;
		this.#draw();
	}
	#draw(): void {
		if (this.#frame || this.#stop.signal.aborted) return;
		this.#frame = requestAnimationFrame(() => {
			this.#frame = 0;
			this.#paint();
		});
	}
	#paint(): void {
		const [figure, shown, { w, h }] = [this.#figure, this.#shown, this.#viewport];
		if (!figure || !shown || this.#places.length === 0) return;
		if (this.#positions.length !== 2 * figure.nodes.length) this.#positions = new Float32Array(2 * figure.nodes.length);
		for (const [i, { id }] of figure.nodes.entries()) {
			// A graph that was replaced a moment ago: its parts follow with the next `show`.
			const index = this.#indexOf.get(id);
			if (index === undefined) return;
			this.#positions[2 * i] = this.#places[2 * index]!;
			this.#positions[2 * i + 1] = this.#places[2 * index + 1]!;
		}
		if (this.#follows) this.#camera = this.#whole(shown.center);
		const ctx = this.#canvas.getContext("2d");
		if (!ctx || w === 0 || h === 0) return;
		const pixelRatio = window.devicePixelRatio || 1;
		const [width, height] = [Math.round(w * pixelRatio), Math.round(h * pixelRatio)];
		// Setting a size empties the canvas, also the same one.
		if (this.#canvas.width !== width) this.#canvas.width = width;
		if (this.#canvas.height !== height) this.#canvas.height = height;
		const indexOf = (key: string | null | undefined) => (key ? (figure.indexOf.get(key) ?? null) : null);
		drawGraph(ctx, {
			figure,
			positions: this.#positions,
			camera: this.#camera,
			viewport: this.#viewport,
			pixelRatio,
			theme: this.#theme,
			hovered: indexOf(this.#hovered),
			selected: indexOf(shown.selected),
			center: indexOf(shown.center),
		});
	}
	/** Everything that is shown, around `center` when there is one. */
	#whole(center: string | undefined): CameraState {
		const at = this.#positions;
		if (at.length === 0) return this.#camera;
		let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
		for (let i = 0; i < at.length; i += 2) {
			left = Math.min(left, at[i]!);
			right = Math.max(right, at[i]!);
			top = Math.min(top, at[i + 1]!);
			bottom = Math.max(bottom, at[i + 1]!);
		}
		const middle = center === undefined ? undefined : this.#placeOf(center);
		if (middle) {
			const [x, y] = [Math.max(right - middle.x, middle.x - left), Math.max(bottom - middle.y, middle.y - top)];
			[left, right, top, bottom] = [middle.x - x, middle.x + x, middle.y - y, middle.y + y];
		}
		return fitBounds({ x: left, y: top, w: right - left, h: bottom - top }, this.#viewport, FIT_PADDING);
	}

	// The pointer

	#spot(event: MouseEvent): Point {
		const frame = this.#canvas.getBoundingClientRect();
		return { x: event.clientX - frame.left, y: event.clientY - frame.top };
	}
	#hit(event: MouseEvent): string | null {
		const figure = this.#figure;
		if (!figure || this.#positions.length !== 2 * figure.nodes.length) return null;
		const { zoom } = this.#camera;
		const spot = this.#spot(event);
		const at = screenToWorld(this.#camera, spot.x, spot.y, this.#viewport);
		const index = hitTestNode(this.#positions, figure.radii, at.x, at.y, HIT_PX / zoom, zoom);
		return index === null ? null : figure.nodes[index]!.id;
	}
	#hover(key: string | null): void {
		if (key === this.#hovered) return;
		this.#hovered = key;
		this.#canvas.style.cursor = key ? "pointer" : "";
		this.#draw();
	}
	#down(event: PointerEvent): void {
		if (event.button !== 0 || this.#press) return;
		this.#press = { id: event.pointerId, x: event.clientX, y: event.clientY, key: this.#hit(event), moved: false };
		this.#canvas.setPointerCapture?.(event.pointerId);
	}
	#move(event: PointerEvent): void {
		const press = this.#press;
		if (!press) return this.#hover(this.#hit(event));
		if (event.pointerId !== press.id) return;
		const [dx, dy] = [event.clientX - press.x, event.clientY - press.y];
		if (!press.moved && Math.hypot(dx, dy) < DRAG_PX) return;
		press.moved = true;
		if (press.key === null) {
			[press.x, press.y] = [event.clientX, event.clientY];
			return this.#look(panCamera(this.#camera, dx, dy));
		}
		const index = this.#indexOf.get(press.key);
		if (index === undefined) return;
		// The rest of the graph must not move under a node that is dragged.
		this.#follows = false;
		const spot = this.#spot(event);
		const at = screenToWorld(this.#camera, spot.x, spot.y, this.#viewport);
		this.#pins.set(press.key, at);
		this.#put(press.key, at);
		this.#layout.send({ op: "pin", graph: this.#number, index, ...at });
		this.#draw();
	}
	#up(event: PointerEvent): void {
		const press = this.#press;
		if (!press || event.pointerId !== press.id) return;
		this.#release();
		if (!press.moved) this.#events.select(press.key);
	}
	#release(): void {
		if (this.#press?.moved && this.#press.key) this.#tellPins();
		this.#press = undefined;
	}
	#open(event: MouseEvent): void {
		const key = this.#hit(event);
		if (key) this.#events.open(key, this.rectOf(key));
	}
	#wheel(event: WheelEvent): void {
		event.preventDefault();
		const unit = event.deltaMode === 1 ? 16 : 1;
		const spot = this.#spot(event);
		// Two fingers that part on a trackpad come as small steps with Ctrl.
		const factor = Math.exp(-event.deltaY * unit * (event.ctrlKey ? 0.01 : 0.002));
		this.#look(zoomCameraAt(this.#camera, factor, spot.x, spot.y, this.#viewport));
	}
}
