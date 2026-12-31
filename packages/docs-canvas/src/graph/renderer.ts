import type { CameraState, Viewport } from "../camera.ts";
import { type Box, overlaps } from "../geometry.ts";
import { cleanEdges, type GraphEdgeInput, type GraphNodeInput } from "./model.ts";

/** Colours of `apps/web/src/styles.css`, by the token they come from. */
export interface GraphTheme {
	/** page */
	ground: string;
	/** soft-hover */
	node: string;
	/** faint */
	nodeBorder: string;
	/** soft */
	nodeDim: string;
	/** line-strong */
	nodeBorderDim: string;
	/** line-strong */
	edge: string;
	/** line */
	edgeDim: string;
	/** blue-glyph: the selected, the centre and the hovered node, and the links of the node in focus. */
	accent: string;
	/** ink */
	label: string;
	/** subtle, which still has a contrast of 4.5 on the page */
	labelDim: string;
	/** A font as the canvas takes it. Its size is `LABEL_SIZE`. */
	font: string;
}

const LABEL_SIZE = 12;
const FONT = `${LABEL_SIZE}px "SF Pro Text", "SF Pro", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", Roboto, sans-serif`;

export const GRAPH_THEMES: Readonly<Record<"light" | "dark", Readonly<GraphTheme>>> = {
	light: {
		ground: "#fcfbf8",
		node: "#e6e3da",
		nodeBorder: "#928e85",
		nodeDim: "#f0eee7",
		nodeBorderDim: "#d4d0c6",
		edge: "#d4d0c6",
		edgeDim: "#e7e4dc",
		accent: "#2563eb",
		label: "#181816",
		labelDim: "#67645e",
		font: FONT,
	},
	dark: {
		ground: "#181816",
		node: "#2c2c29",
		nodeBorder: "#6c6a64",
		nodeDim: "#21211f",
		nodeBorderDim: "#41413d",
		edge: "#41413d",
		edgeDim: "#2c2c29",
		accent: "#60a5fa",
		label: "#eeeeea",
		labelDim: "#9d9b94",
		font: FONT,
	},
};

/** A graph made ready once for many frames. Indices are those of `nodes`. */
export interface GraphFigure {
	nodes: readonly GraphNodeInput[];
	indexOf: ReadonlyMap<string, number>;
	/** The two ends of each edge in turn. */
	links: Uint32Array;
	/** In world units, by degree. */
	radii: Float32Array;
	labels: readonly string[];
	/** All nodes, those with the most neighbours first. */
	byDegree: Uint32Array;
}

/** Longest label, in letters of Latin. A Chinese one takes the room of two. */
const LABEL_LENGTH = 32;
function shorten(title: string): string {
	const letters = [...title.trim().replace(/\s+/g, " ")];
	let room = LABEL_LENGTH;
	const end = letters.findIndex((letter) => (room -= letter.codePointAt(0)! >= 0x1100 ? 2 : 1) < 0);
	return end < 0 ? letters.join("") : `${letters.slice(0, end).join("").trimEnd()}…`;
}

export function graphFigure(
	{ nodes, edges, degrees }: { nodes: readonly GraphNodeInput[]; edges: readonly GraphEdgeInput[]; degrees: ReadonlyMap<string, number> },
	{ minRadius = 4, maxRadius = 14 }: { minRadius?: number; maxRadius?: number } = {},
): GraphFigure {
	const indexOf = new Map(nodes.map(({ id }, i) => [id, i]));
	const degree = nodes.map(({ id }) => degrees.get(id) ?? 0);
	// A small graph has no hubs: a node with three neighbours is not as large as one with thirty elsewhere.
	const most = degree.reduce((a, b) => Math.max(a, b), 16);
	return {
		nodes,
		indexOf,
		links: Uint32Array.from(cleanEdges(nodes, edges).flatMap(({ source, target }) => [indexOf.get(source)!, indexOf.get(target)!])),
		radii: Float32Array.from(degree, (own) => minRadius + (maxRadius - minRadius) * Math.sqrt(own / most)),
		labels: nodes.map(({ title }) => shorten(title)),
		byDegree: Uint32Array.from(nodes.map((_, i) => i).sort((a, b) => degree[b]! - degree[a]! || a - b)),
	};
}

export interface GraphScene {
	figure: GraphFigure;
	/** x and y of each node in turn, from the layout of the same nodes. */
	positions: Float32Array;
	camera: CameraState;
	viewport: Viewport;
	/** Pixels of the canvas for each CSS pixel. */
	pixelRatio: number;
	theme: GraphTheme;
	hovered?: number | null;
	selected?: number | null;
	/** The open document in its own neighbourhood. */
	center?: number | null;
}

export type GraphContext = Pick<
	CanvasRenderingContext2D,
	| "arc"
	| "beginPath"
	| "fill"
	| "fillRect"
	| "fillStyle"
	| "fillText"
	| "font"
	| "globalAlpha"
	| "lineJoin"
	| "lineTo"
	| "lineWidth"
	| "measureText"
	| "moveTo"
	| "restore"
	| "save"
	| "setLineDash"
	| "setTransform"
	| "stroke"
	| "strokeStyle"
	| "strokeText"
	| "textAlign"
	| "textBaseline"
>;

/** Seen from far away a node is still a dot with this radius on the screen. */
const SMALLEST = 1.5;
/** The links of the node in focus, and the outline of the hovered one. */
const FOCUS_LINE = 1.5;
/** From the edge of a node to the ring around it, and to its label. */
const RING_GAP = 3;
const LABEL_GAP = 5;
const LABEL_HEIGHT = 16;
/** Room at both sides of a label, so that two never read as one. */
const LABEL_SIDE = 4;
/** A label begins to show when its node has the first radius on the screen, and is whole at the second. */
const LABEL_FROM = 1.2;
const LABEL_FULL = 2.4;
/** So many of the best connected nodes keep their labels from any distance. The last few of them fade. */
const LANDMARKS = 12;
const FADING_LANDMARKS = 4;
/** One path with all links of a large graph is slow to stroke. */
const LINKS_IN_PATH = 500;

export interface PlacedLabel {
	index: number;
	/** On the screen, with the room around the text. */
	box: Box;
	alpha: number;
}

/** The nodes that stand out: the one in focus (under the pointer, else selected) and its neighbours. Null without a focus. */
function focusOf({ figure, hovered, selected }: GraphScene): { focus: number; near: Set<number> } | null {
	const focus = hovered ?? selected;
	if (focus === undefined || focus === null) return null;
	const near = new Set<number>();
	for (let i = 0; i < figure.links.length; i += 2) {
		const [a, b] = [figure.links[i]!, figure.links[i + 1]!];
		if (a === focus) near.add(b);
		else if (b === focus) near.add(a);
	}
	return { focus, near };
}

/** The parts of a scene on the screen. */
function project({ figure, positions, camera, viewport }: GraphScene) {
	const x = (i: number): number => (positions[2 * i]! - camera.x) * camera.zoom + viewport.w / 2;
	const y = (i: number): number => (positions[2 * i + 1]! - camera.y) * camera.zoom + viewport.h / 2;
	const radius = (i: number): number => Math.max(SMALLEST, figure.radii[i]! * camera.zoom);
	const seen = (i: number): boolean => {
		const reach = radius(i) + RING_GAP + 2;
		return x(i) + reach >= 0 && x(i) - reach <= viewport.w && y(i) + reach >= 0 && y(i) - reach <= viewport.h;
	};
	return { x, y, radius, seen };
}

/**
 * Chooses the labels: first the node under the pointer, then the selected one, the centre, the neighbours of the node in
 * focus, and the others by their degree. A label that would touch an earlier one is left out, and so is one of the others
 * that would cover a neighbour. Far away the labels of small nodes fade, but never those of the first four kinds.
 */
export function placeLabels(scene: GraphScene, widthOf: (label: string) => number): PlacedLabel[] {
	const { figure, hovered, selected, center, camera } = scene;
	const { x, y, radius, seen } = project(scene);
	const near = focusOf(scene)?.near ?? new Set<number>();
	const placed: PlacedLabel[] = [];
	const done = new Set<number>();
	// What is taken, by the bands of the screen it touches, each as high as a label.
	const bands = new Map<number, Box[]>();
	const bandsOf = (box: Box): number[] => {
		const first = Math.floor(box.y / LABEL_HEIGHT);
		return Array.from({ length: Math.floor((box.y + box.h) / LABEL_HEIGHT) - first + 1 }, (_, i) => first + i);
	};
	const take = (box: Box): void => {
		for (const band of bandsOf(box)) {
			const others = bands.get(band);
			if (others) others.push(box);
			else bands.set(band, [box]);
		}
	};
	const place = (index: number, alpha: number): void => {
		if (done.has(index)) return;
		done.add(index);
		const label = figure.labels[index]!;
		if (alpha <= 0 || !label || !seen(index)) return;
		const w = widthOf(label) + 2 * LABEL_SIDE;
		const box = { x: x(index) - w / 2, y: y(index) + radius(index) + LABEL_GAP, w, h: LABEL_HEIGHT };
		if (bandsOf(box).some((band) => bands.get(band)?.some((other) => overlaps(box, other)))) return;
		take(box);
		placed.push({ index, box, alpha });
	};
	for (const index of [hovered, selected, center]) if (index !== undefined && index !== null) place(index, 1);
	for (const index of figure.byDegree) if (near.has(index)) place(index, 1);
	for (const index of near) {
		const r = radius(index);
		if (seen(index)) take({ x: x(index) - r, y: y(index) - r, w: 2 * r, h: 2 * r });
	}
	for (const [rank, index] of figure.byDegree.entries()) {
		const bySize = (figure.radii[index]! * camera.zoom - LABEL_FROM) / (LABEL_FULL - LABEL_FROM);
		const alpha = Math.min(1, Math.max(bySize, (LANDMARKS - rank) / FADING_LANDMARKS));
		// The rest have fewer neighbours still, and so are smaller.
		if (alpha <= 0) break;
		place(index, alpha);
	}
	return placed;
}

/** Widths stay with the figure, for measuring is the dearest part of a label. */
const measured = new WeakMap<GraphFigure, { font: string; widths: Map<string, number> }>();
function widthsOf(ctx: GraphContext, figure: GraphFigure, font: string): (label: string) => number {
	let known = measured.get(figure);
	if (known?.font !== font) measured.set(figure, (known = { font, widths: new Map() }));
	const { widths } = known;
	return (label) => {
		let width = widths.get(label);
		if (width === undefined) widths.set(label, (width = ctx.measureText(label).width));
		return width;
	};
}

/** Paints the whole canvas, which must be `viewport` times `pixelRatio` large. */
export function drawGraph(ctx: GraphContext, scene: GraphScene): void {
	const { figure, positions, viewport, pixelRatio, theme, selected, center, hovered } = scene;
	if (positions.length !== figure.nodes.length * 2) {
		throw new Error(`The graph has ${figure.nodes.length} nodes, but there are ${positions.length / 2} positions`);
	}
	const { x, y, radius, seen } = project(scene);
	const around = focusOf(scene);
	const stands = (i: number): boolean => !around || i === around.focus || around.near.has(i) || i === selected || i === center;

	ctx.save();
	ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
	ctx.fillStyle = theme.ground;
	ctx.fillRect(0, 0, viewport.w, viewport.h);

	const drawLinks = (color: string, width: number, wanted: (a: number, b: number) => boolean): void => {
		ctx.strokeStyle = color;
		ctx.lineWidth = width;
		let inPath = 0;
		for (let i = 0; i < figure.links.length; i += 2) {
			const [a, b] = [figure.links[i]!, figure.links[i + 1]!];
			if (!wanted(a, b)) continue;
			const [ax, ay, bx, by] = [x(a), y(a), x(b), y(b)];
			if (Math.max(ax, bx) < 0 || Math.min(ax, bx) > viewport.w || Math.max(ay, by) < 0 || Math.min(ay, by) > viewport.h) continue;
			if (inPath === 0) ctx.beginPath();
			ctx.moveTo(ax, ay);
			ctx.lineTo(bx, by);
			if (++inPath === LINKS_IN_PATH) {
				ctx.stroke();
				inPath = 0;
			}
		}
		if (inPath > 0) ctx.stroke();
	};
	const ofFocus = (a: number, b: number): boolean => a === around?.focus || b === around?.focus;
	drawLinks(around ? theme.edgeDim : theme.edge, 1, (a, b) => !ofFocus(a, b));
	if (around) drawLinks(theme.accent, FOCUS_LINE, ofFocus);

	const drawNodes = (nodes: readonly number[], fill: string, border: string, dashed: boolean, width = 1): void => {
		if (nodes.length === 0) return;
		ctx.beginPath();
		for (const i of nodes) {
			ctx.moveTo(x(i) + radius(i), y(i));
			ctx.arc(x(i), y(i), radius(i), 0, 2 * Math.PI);
		}
		ctx.fillStyle = fill;
		ctx.fill();
		ctx.strokeStyle = border;
		ctx.lineWidth = width;
		// Around a small node the dashes are shorter, or only one of them would fit.
		const dash = Math.min(3, radius(nodes[0]!) * 0.8);
		ctx.setLineDash(dashed ? [dash, dash * 0.7] : []);
		ctx.stroke();
		ctx.setLineDash([]);
	};
	const missing = (i: number): boolean => figure.nodes[i]!.unresolved === true;
	const shown = figure.nodes.map((_, i) => i).filter(seen);
	for (const bright of [false, true]) {
		const group = shown.filter((i) => stands(i) === bright);
		const border = bright ? theme.nodeBorder : theme.nodeBorderDim;
		// Filled with the ground, so that a hollow node hides the links under it.
		drawNodes(group.filter(missing), theme.ground, border, true);
		drawNodes(
			group.filter((i) => !missing(i)),
			bright ? theme.node : theme.nodeDim,
			border,
			false,
		);
	}
	for (const i of new Set([selected, center])) {
		if (i === undefined || i === null || !seen(i)) continue;
		ctx.strokeStyle = theme.accent;
		ctx.lineWidth = 2;
		ctx.beginPath();
		ctx.arc(x(i), y(i), radius(i) + RING_GAP, 0, 2 * Math.PI);
		ctx.stroke();
	}
	if (hovered !== undefined && hovered !== null && seen(hovered)) {
		const hollow = missing(hovered);
		drawNodes([hovered], hollow ? theme.ground : theme.node, theme.accent, hollow, FOCUS_LINE);
	}

	ctx.font = theme.font;
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	ctx.lineJoin = "round";
	ctx.lineWidth = 3;
	ctx.strokeStyle = theme.ground;
	for (const { index, box, alpha } of placeLabels(scene, widthsOf(ctx, figure, theme.font))) {
		const label = figure.labels[index]!;
		const [midX, midY] = [box.x + box.w / 2, box.y + box.h / 2];
		ctx.globalAlpha = alpha;
		ctx.strokeText(label, midX, midY);
		ctx.fillStyle = stands(index) ? theme.label : theme.labelDim;
		ctx.fillText(label, midX, midY);
	}
	ctx.restore();
}

/** The node at a world point, or null. Where nodes lie over each other, the one whose middle is nearest. */
export function hitTestNode(
	positions: Float32Array,
	radii: Float32Array,
	worldX: number,
	worldY: number,
	/** In world units: divide screen pixels by the zoom. */
	hitPadding = 0,
	/** Of the camera. Far away a node is drawn larger than its radius, and is hit where it is seen. */
	zoom = 1,
): number | null {
	let found: number | null = null;
	let nearest = Infinity;
	for (let i = 0; i < radii.length; i++) {
		const dx = positions[2 * i]! - worldX;
		const dy = positions[2 * i + 1]! - worldY;
		const square = dx * dx + dy * dy;
		if (square < nearest && square <= (Math.max(radii[i]!, SMALLEST / zoom) + hitPadding) ** 2) {
			nearest = square;
			found = i;
		}
	}
	return found;
}
