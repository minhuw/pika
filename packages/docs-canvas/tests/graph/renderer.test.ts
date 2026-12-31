import { describe, expect, it } from "vitest";
import { overlaps } from "../../src/geometry.ts";
import {
	drawGraph,
	filterGraph,
	GRAPH_THEMES,
	GraphLayout,
	type GraphContext,
	type GraphNodeInput,
	type GraphScene,
	graphFigure,
	hitTestNode,
	placeLabels,
} from "../../src/graph/index.ts";
import { vault } from "./vault.ts";

const theme = GRAPH_THEMES.light;
const widthOf = (label: string): number => label.length * 7;

type Circle = { x: number; y: number; r: number; color: string; fill: string; dashed: boolean };
/** A canvas that notes what is stroked and written on it. */
function canvas() {
	const seen = { circles: [] as Circle[], lines: [] as { color: string; count: number }[], texts: [] as { text: string; color: string }[] };
	const calls: string[] = [];
	let [arcs, lines, dash] = [[] as [number, number, number][], 0, [] as number[]];
	let measured = 0;
	const ctx = {
		fillStyle: "",
		strokeStyle: "",
		font: "",
		globalAlpha: 1,
		lineJoin: "miter",
		lineWidth: 1,
		textAlign: "start",
		textBaseline: "alphabetic",
		arc: (x: number, y: number, r: number) => void arcs.push([x, y, r]),
		beginPath: () => {
			arcs = [];
			lines = 0;
		},
		fill() {},
		fillRect: (...box: number[]) => void calls.push(`ground ${ctx.fillStyle} ${box}`),
		fillText: (text: string) => void seen.texts.push({ text, color: ctx.fillStyle }),
		lineTo: () => void lines++,
		measureText: (text: string) => {
			measured++;
			return { width: widthOf(text) };
		},
		moveTo() {},
		restore: () => void calls.push("restore"),
		save: () => void calls.push("save"),
		setLineDash: (next: number[]) => {
			dash = next;
		},
		setTransform: (...matrix: number[]) => void calls.push(`transform ${matrix}`),
		stroke: () => {
			if (lines > 0) seen.lines.push({ color: ctx.strokeStyle, count: lines });
			for (const [x, y, r] of arcs) seen.circles.push({ x, y, r, color: ctx.strokeStyle, fill: ctx.fillStyle, dashed: dash.length > 0 });
		},
		strokeText() {},
	};
	return { ctx: ctx as unknown as GraphContext, seen, calls, measured: () => measured };
}

/** a - b - c in a row, d (unresolved) linked with a, and e far away. */
const nodes: GraphNodeInput[] = [
	{ id: "a", title: "A" },
	{ id: "b", title: "B" },
	{ id: "c", title: "C" },
	{ id: "d", title: "D", unresolved: true },
	{ id: "e", title: "E" },
];
const edges = ["ab", "bc", "ad"].map((pair) => ({ source: pair[0]!, target: pair[1]! }));
const scene = (more: Partial<GraphScene> = {}): GraphScene => ({
	figure: graphFigure(filterGraph(nodes, edges, {})),
	positions: Float32Array.from([0, 0, 100, 0, 200, 0, 0, 100, 5000, 5000]),
	camera: { x: 0, y: 0, zoom: 1 },
	viewport: { w: 800, h: 600 },
	pixelRatio: 2,
	theme,
	...more,
});
const linesOf = (seen: { lines: { color: string; count: number }[] }) =>
	Object.fromEntries(seen.lines.map(({ color, count }) => [color, count]));

function contrast(a: string, b: string): number {
	const light = (color: string): number => {
		const [r, g, blue] = [1, 3, 5].map((at) => {
			const part = Number.parseInt(color.slice(at, at + 2), 16) / 255;
			return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r! + 0.7152 * g! + 0.0722 * blue!;
	};
	const [low, high] = [light(a), light(b)].sort((x, y) => x - y);
	return (high! + 0.05) / (low! + 0.05);
}

it.each(["light", "dark"] as const)("has labels that can be read and nodes that can be seen in the %s theme", (name) => {
	const { ground, label, labelDim, nodeBorder, accent } = GRAPH_THEMES[name];
	for (const text of [label, labelDim]) expect(contrast(text, ground)).toBeGreaterThanOrEqual(4.5);
	for (const mark of [nodeBorder, accent]) expect(contrast(mark, ground)).toBeGreaterThanOrEqual(3);
});

describe("graphFigure", () => {
	it("makes nodes larger with their degree, within the limits", () => {
		const view = vault(300, 900);
		const { radii, byDegree } = graphFigure(filterGraph(view.nodes, view.edges, {}), { minRadius: 5, maxRadius: 12 });
		expect(radii[byDegree[0]!]).toBe(12);
		expect(Math.min(...radii)).toBeGreaterThanOrEqual(5);
		expect([...byDegree].every((index, i) => i === 0 || radii[index]! <= radii[byDegree[i - 1]!]!)).toBe(true);
	});
	it("shortens long titles, Chinese ones sooner, without cutting a sign in two", () => {
		const label = (title: string) => graphFigure({ nodes: [{ id: "a", title }], edges: [], degrees: new Map() }).labels[0];
		expect(label("  Two\n words ")).toBe("Two words");
		expect(label("x".repeat(32))).toBe("x".repeat(32));
		expect(label("x".repeat(33))).toBe(`${"x".repeat(32)}…`);
		expect(label("图".repeat(40))).toBe(`${"图".repeat(16)}…`);
		expect(label("😀".repeat(40))).toBe(`${"😀".repeat(16)}…`);
	});
});

describe("drawGraph", () => {
	it("paints the ground for the pixels of the screen, and leaves the canvas as it was", () => {
		const { ctx, calls } = canvas();
		drawGraph(ctx, scene());
		expect(calls).toEqual(["save", "transform 2,0,0,2,0,0", `ground ${theme.ground} 0,0,800,600`, "restore"]);
	});

	it("is neutral at rest, with hollow dashed circles for unresolved nodes, and leaves out what is not on the screen", () => {
		const { ctx, seen } = canvas();
		drawGraph(ctx, scene());
		expect(linesOf(seen)).toEqual({ [theme.edge]: 3 });
		expect(seen.circles).toHaveLength(4);
		expect(seen.circles.filter(({ dashed }) => dashed)).toMatchObject([{ x: 400, y: 400, fill: theme.ground, color: theme.nodeBorder }]);
		expect(seen.circles.every(({ color }) => color === theme.nodeBorder)).toBe(true);
		expect(seen.texts.map(({ text }) => text).sort()).toEqual(["A", "B", "C", "D"]);
	});

	it("leaves out links that pass beside the screen, and draws one whose ends are both outside", () => {
		const { ctx, seen } = canvas();
		drawGraph(ctx, scene({ camera: { x: 50, y: 0, zoom: 4 }, viewport: { w: 100, h: 100 } }));
		expect(seen.circles).toHaveLength(0);
		expect(linesOf(seen)).toEqual({ [theme.edge]: 1 });
	});

	it("has blue links for the node under the pointer, and dims what is not beside it", () => {
		const { ctx, seen } = canvas();
		drawGraph(ctx, scene({ hovered: 0 }));
		expect(linesOf(seen)).toEqual({ [theme.edgeDim]: 1, [theme.accent]: 2 });
		expect(seen.circles.filter(({ color }) => color === theme.nodeBorderDim)).toMatchObject([{ x: 600 }]);
		expect(seen.circles.filter(({ color }) => color === theme.accent)).toMatchObject([{ x: 400, y: 300, dashed: false }]);
		expect(Object.fromEntries(seen.texts.map(({ text, color }) => [text, color]))).toEqual({
			A: theme.label,
			B: theme.label,
			C: theme.labelDim,
			D: theme.label,
		});
	});

	it("puts a blue ring around the selected node and the centre, and the pointer decides whose links are blue", () => {
		const { ctx, seen } = canvas();
		drawGraph(ctx, scene({ hovered: 2, selected: 1, center: 0 }));
		// The outline of c, which is under the pointer, is blue too.
		const rings = seen.circles.filter(({ color, x }) => color === theme.accent && x !== 600);
		expect(rings.map(({ x }) => x).sort()).toEqual([400, 500]);
		expect(linesOf(seen)[theme.accent]).toBe(1);
	});

	it("outlines the node under the pointer in the blue of its links, and an unresolved one with dashes", () => {
		for (const name of ["light", "dark"] as const) {
			const { ctx, seen } = canvas();
			const { accent, ground } = GRAPH_THEMES[name];
			drawGraph(ctx, scene({ hovered: 3, theme: GRAPH_THEMES[name] }));
			expect(linesOf(seen)[accent]).toBe(1);
			expect(seen.circles.filter(({ color }) => color === accent)).toMatchObject([{ x: 400, y: 400, fill: ground, dashed: true }]);
		}
	});

	it("measures a label once for many frames", () => {
		const { ctx, measured } = canvas();
		const still = scene();
		drawGraph(ctx, still);
		drawGraph(ctx, still);
		expect(measured()).toBe(4);
	});

	it("refuses the positions of another graph", () => {
		expect(() => drawGraph(canvas().ctx, scene({ positions: new Float32Array(4) }))).toThrow("5 nodes, but there are 2 positions");
	});
});

describe("placeLabels", () => {
	it("prefers the pointer, then the selected node, the centre, and more neighbours", () => {
		const crowded = (more: Partial<GraphScene>) =>
			placeLabels(scene({ positions: Float32Array.from({ length: 10 }, (_, i) => i / 10), ...more }), widthOf).map(({ index }) => index);
		expect(crowded({ hovered: 4, selected: 3, center: 2 })).toEqual([4]);
		expect(crowded({ selected: 3, center: 2 })).toEqual([3]);
		expect(crowded({ center: 2 })).toEqual([2]);
		expect(crowded({})).toEqual([0]);
	});

	it("does not cover a neighbour of the node in focus with the label of another", () => {
		// The label of c would lie on b.
		const positions = Float32Array.from([0, 0, 100, 0, 100, -15, 0, 100, 5000, 5000]);
		const labelled = (more: Partial<GraphScene>) => placeLabels(scene({ positions, ...more }), widthOf).map(({ index }) => index);
		expect(labelled({})).toContain(2);
		expect(labelled({ hovered: 0 })).not.toContain(2);
		expect(labelled({ hovered: 2 })).toContain(2);
	});

	it("keeps 1,000 nodes legible at every zoom: no two labels touch, and small ones fade out", () => {
		const { nodes: many, edges: links } = vault(1000, 2500);
		const layout = new GraphLayout({ nodes: many, edges: links });
		layout.step(120);
		const figure = graphFigure(filterGraph(many, links, {}));
		const at = (zoom: number) =>
			placeLabels(scene({ figure, positions: layout.getPositions(), camera: { x: 0, y: 0, zoom }, hovered: null }), widthOf);
		for (const zoom of [0.08, 0.15, 0.3, 0.6, 1, 2]) {
			const labels = at(zoom);
			expect(labels.length).toBeGreaterThan(0);
			expect(labels.some(({ box }, i) => labels.slice(i + 1).some((other) => overlaps(box, other.box)))).toBe(false);
			expect(labels.every(({ alpha }) => alpha > 0 && alpha <= 1)).toBe(true);
		}
		expect(at(0.08).length).toBeLessThanOrEqual(12);
		expect(at(0.4).some(({ alpha }) => alpha < 1)).toBe(true);
		expect(at(1).every(({ alpha }) => alpha === 1)).toBe(true);
	});
});

describe("hitTestNode", () => {
	const positions = Float32Array.from([0, 0, 10, 0, 100, 100]);
	const radii = Float32Array.from([14, 4, 4]);
	it("finds the nearest node under the point, and none beside them", () => {
		expect(hitTestNode(positions, radii, 1, 1)).toBe(0);
		expect(hitTestNode(positions, radii, 9, 0)).toBe(1);
		expect(hitTestNode(positions, radii, 100, 104)).toBe(2);
		expect(hitTestNode(positions, radii, 100, 104.5)).toBeNull();
		expect(hitTestNode(new Float32Array(0), new Float32Array(0), 0, 0)).toBeNull();
	});
	it("hits a far node on the whole dot that is drawn for it", () => {
		const zoom = 0.08;
		const { ctx, seen } = canvas();
		const far = scene({ camera: { x: 0, y: 0, zoom } });
		drawGraph(ctx, far);
		const dot = seen.circles.find(({ x }) => x === 400 + 200 * zoom)!;
		expect(dot.r).toBe(1.5);
		const hit = (px: number, padding = 0) => hitTestNode(far.positions, far.figure.radii, 200 + px / zoom, 0, padding / zoom, zoom);
		expect(hit(1.49)).toBe(2);
		expect(hit(1.51)).toBeNull();
		expect(hit(5.49, 4)).toBe(2);
		expect(hit(5.51, 4)).toBeNull();
	});
	it("reaches further with padding", () => {
		expect(hitTestNode(positions, radii, 100, 109, 6)).toBe(2);
		expect(hitTestNode(positions, radii, 100, 111, 6)).toBeNull();
	});
});
