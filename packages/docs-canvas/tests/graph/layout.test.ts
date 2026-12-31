import { describe, expect, it } from "vitest";
import { GraphLayout, positionsById } from "../../src/graph/index.ts";
import { Quadtree } from "../../src/graph/quadtree.ts";
import { randomFrom, vault } from "./vault.ts";

const settle = (layout: GraphLayout): Float32Array => {
	layout.step(2000);
	expect(layout.isSettled()).toBe(true);
	return layout.getPositions();
};
const finite = (positions: Float32Array): boolean => positions.every(Number.isFinite);
const between = (positions: Float32Array, a: number, b: number): number =>
	Math.hypot(positions[2 * a]! - positions[2 * b]!, positions[2 * a + 1]! - positions[2 * b + 1]!);

describe("Quadtree", () => {
	it("comes near the sum over all pairs, with far fewer terms", () => {
		const random = randomFrom(5);
		const count = 2000;
		const x = Float64Array.from({ length: count }, () => random() * 3000);
		const y = Float64Array.from({ length: count }, () => random() * 3000);
		const tree = new Quadtree(x, y, random);
		tree.build();
		let [off, whole, terms] = [0, 0, 0];
		for (let i = 0; i < count; i++) {
			let [fx, fy] = [0, 0];
			for (let j = 0; j < count; j++) {
				if (i === j) continue;
				const [dx, dy] = [x[i]! - x[j]!, y[i]! - y[j]!];
				const square = dx * dx + dy * dy;
				const push = 1 / (Math.sqrt(square) * Math.max(Math.sqrt(square), 4));
				fx += dx * push;
				fy += dy * push;
			}
			terms += tree.repulsion(i);
			off += (tree.fx - fx) ** 2 + (tree.fy - fy) ** 2;
			whole += fx * fx + fy * fy;
		}
		expect(Math.sqrt(off / whole)).toBeLessThan(0.03);
		expect(terms / count).toBeLessThan(count / 10);
	});

	it("parts bodies in one place, and bodies nearer than the deepest cell", () => {
		const x = Float64Array.from({ length: 300 }, (_, i) => (i < 200 ? 5 : 5 + i * 1e-13));
		const tree = new Quadtree(Float64Array.from([...x, 1e6]), new Float64Array(301), randomFrom(3));
		tree.build();
		for (let i = 0; i < 301; i++) {
			tree.repulsion(i);
			expect(Math.hypot(tree.fx, tree.fy)).toBeGreaterThan(0);
			expect(Number.isFinite(tree.fx + tree.fy)).toBe(true);
		}
	});
});

describe("GraphLayout", () => {
	it("is at rest without nodes, and brings a single one near the origin", () => {
		const empty = new GraphLayout({ nodes: [], edges: [] });
		empty.step(5);
		expect([empty.isSettled(), empty.getBounds(), empty.getPositions().length]).toEqual([true, null, 0]);
		const single = settle(new GraphLayout({ nodes: [{ id: "a" }], edges: [] }));
		expect(Math.hypot(single[0]!, single[1]!)).toBeLessThan(60);
	});

	it("spreads nodes that all start in one place", () => {
		const { nodes, edges } = vault(400, 600);
		const layout = new GraphLayout({ nodes, edges, positions: new Map(nodes.map(({ id }) => [id, { x: 3, y: 3 }])) });
		const positions = settle(layout);
		expect(finite(positions)).toBe(true);
		expect(new Set(positions).size).toBeGreaterThan(700);
		expect(layout.getBounds()!.w).toBeGreaterThan(200);
		expect(layout.getBounds()!.w).toBeLessThan(5000);
	});

	it("gives the same picture at every run, in whatever order nodes and edges come", () => {
		const { nodes, edges } = vault(150, 300);
		const first = settle(new GraphLayout({ nodes, edges }));
		expect(settle(new GraphLayout({ nodes, edges }))).toEqual(first);
		const turned = [...nodes].reverse();
		const second = settle(new GraphLayout({ nodes: turned, edges: [...edges].reverse() }));
		expect(positionsById(turned, second).get("n17")).toEqual(positionsById(nodes, first).get("n17"));
		expect(settle(new GraphLayout({ nodes, edges, seed: 9 }))).not.toEqual(first);
	});

	it("puts linked nodes nearer than others, and keeps parts without links in reach", () => {
		const nodes = "abcdefgh".split("").map((id) => ({ id }));
		const edges = ["ab", "bc", "ca", "de", "ef", "fd"].map((pair) => ({ source: pair[0]!, target: pair[1]! }));
		const layout = new GraphLayout({ nodes, edges });
		const positions = settle(layout);
		expect(between(positions, 0, 1)).toBeGreaterThan(40);
		expect(between(positions, 0, 1)).toBeLessThan(between(positions, 0, 3));
		expect(Math.max(layout.getBounds()!.w, layout.getBounds()!.h)).toBeLessThan(600);
	});

	it("holds a pinned node where it is dragged while its neighbours follow, and lets it go", () => {
		const { nodes, edges } = vault(40, 60);
		const layout = new GraphLayout({ nodes, edges: [...edges, { source: "n7", target: "n39" }] });
		const positions = settle(layout);
		const before = between(positions, 7, 39);
		const start = { x: positions[14]!, y: positions[15]! };
		for (let move = 1; move <= 40; move++) {
			layout.pinNode(7, start.x + move * 20, start.y);
			expect(positions[14]).toBeCloseTo(start.x + move * 20, 2);
			const neighbour = [positions[78]!, positions[79]!];
			layout.step();
			expect([positions[14], positions[15]]).toEqual([Math.fround(start.x + move * 20), Math.fround(start.y)]);
			expect(Math.hypot(positions[78]! - neighbour[0]!, positions[79]! - neighbour[1]!)).toBeLessThan(60);
		}
		settle(layout);
		expect(positions[14]).toBeCloseTo(start.x + 800, 2);
		expect(between(positions, 7, 39)).toBeLessThan(before + 400);
		layout.unpinNode(7);
		expect(layout.isSettled()).toBe(false);
		settle(layout);
		expect(positions[14]).toBeLessThan(start.x + 400);
	});

	it("refuses a node that is not there, and two with one id", () => {
		const layout = new GraphLayout({ nodes: [{ id: "a" }], edges: [] });
		expect(() => layout.pinNode(1, 0, 0)).toThrow(RangeError);
		expect(() => layout.unpinNode(-1)).toThrow(RangeError);
		expect(() => new GraphLayout({ nodes: [{ id: "a" }, { id: "a" }], edges: [] })).toThrow("same id");
	});

	it("starts where the nodes stood, and one more node hardly moves them", () => {
		const { nodes, edges } = vault(200, 400);
		const known = positionsById(nodes, settle(new GraphLayout({ nodes, edges })));
		const again = new GraphLayout({ nodes, edges, positions: known });
		expect(positionsById(nodes, again.getPositions())).toEqual(known);

		const more = [{ id: "a new one" }, ...nodes];
		const layout = new GraphLayout({ nodes: more, edges: [...edges, { source: "a new one", target: "n50" }], positions: known });
		expect(between(layout.getPositions(), 0, 51)).toBeCloseTo(60, 2);
		const { w } = layout.getBounds()!;
		const after = positionsById(more, settle(layout));
		const moved = nodes.map(({ id }) => Math.hypot(after.get(id)!.x - known.get(id)!.x, after.get(id)!.y - known.get(id)!.y));
		expect(moved.reduce((a, b) => a + b) / moved.length).toBeLessThan(w * 0.03);
	});

	const FAR = [
		[1e40, 1e40],
		[1e200, 0],
		[-Number.MAX_VALUE, Number.MAX_VALUE],
	] as const;
	const NOWHERE = [
		[Number.NaN, 0],
		[0, Number.POSITIVE_INFINITY],
	] as const;
	/** Every place and the box around them, at every tick until the layout rests. */
	function staysInReach(layout: GraphLayout): void {
		for (let tick = 0; ; tick++) {
			expect(layout.getPositions().every((coord) => Math.abs(coord) <= 1e6)).toBe(true);
			const { x, y, w, h } = layout.getBounds()!;
			expect([x, y, w, h].every(Number.isFinite)).toBe(true);
			if (layout.isSettled()) return;
			expect(tick).toBeLessThan(1000);
			layout.step();
		}
	}

	it.each(FAR)("stays finite with nodes that stood at %d, %d", (x, y) => {
		const { nodes, edges } = vault(20, 30);
		staysInReach(new GraphLayout({ nodes, edges, positions: new Map([["n3", { x, y }]]) }));
		staysInReach(new GraphLayout({ nodes, edges, positions: new Map(nodes.map(({ id }) => [id, { x, y }])) }));
	});

	it.each(FAR)("stays finite with a node that is dragged to %d, %d and let go", (x, y) => {
		const layout = new GraphLayout(vault(20, 30));
		layout.pinNode(3, x, y);
		const at = (coord: number): number => Math.max(-1e6, Math.min(1e6, coord));
		expect([...layout.getPositions().slice(6, 8)]).toEqual([at(x), at(y)]);
		staysInReach(layout);
		layout.unpinNode(3);
		staysInReach(layout);
	});

	it.each(NOWHERE)("does not take the place %d, %d, saved or dragged to", (x, y) => {
		const { nodes, edges } = vault(20, 30);
		const fresh = new GraphLayout({ nodes, edges });
		const layout = new GraphLayout({ nodes, edges, positions: new Map([["n3", { x, y }]]) });
		expect(layout.getPositions()).toEqual(fresh.getPositions());
		staysInReach(layout);
		const before = layout.getPositions().slice();
		layout.pinNode(3, x, y);
		expect(layout.isSettled()).toBe(true);
		expect(layout.getPositions()).toEqual(before);
	});

	it.each([
		[500, 1500, 4000],
		[2000, 6000, 8000],
	])("settles %d nodes with %d links", { timeout: 120_000 }, (count, links, extent) => {
		const layout = new GraphLayout(vault(count, links));
		const ticks: number[] = [];
		while (!layout.isSettled()) {
			const start = performance.now();
			layout.step();
			ticks.push(performance.now() - start);
		}
		ticks.sort((a, b) => a - b);
		const { w, h } = layout.getBounds()!;
		const [median, late] = [0.5, 0.95].map((part) => ticks[Math.floor(ticks.length * part)]!.toFixed(2));
		console.info(`${count} nodes, ${links} links: ${ticks.length} ticks, median ${median} ms, 95th percentile ${late} ms`);
		expect(finite(layout.getPositions())).toBe(true);
		expect(Math.max(w, h)).toBeLessThan(extent);
		expect(Math.min(w, h)).toBeGreaterThan(extent / 10);
		// Many times what it takes on a machine at rest: the terms of the tree are counted above, this only finds a hang.
		expect(Number(median)).toBeLessThan(100);
	});
});
