import type { Box, Point } from "../geometry.ts";
import { cleanEdges, type GraphEdgeInput } from "./model.ts";
import { Quadtree } from "./quadtree.ts";

/** Where nodes stood before, by id. */
export type GraphPositions = ReadonlyMap<string, Point>;

export interface GraphLayoutInput {
	nodes: readonly { id: string }[];
	edges: readonly GraphEdgeInput[];
	/** Known nodes start where they stood, and new ones beside a neighbour. */
	positions?: GraphPositions;
	/** The number of nodes unless given. */
	seed?: number;
}

/** Length of a link between two nodes without other links, in world units. */
const REST = 60;
const REPULSION = 300;
const GRAVITY = 0.15;
/** What a node keeps of its velocity from one tick to the next. */
const DAMPING = 0.6;
/** Many nodes in one place push hard. No node goes further than this in one tick. */
const MAX_STEP = 2 * REST;

/** No node stands further than this from the origin on either axis. A `Float32Array` still tells tenths apart there. */
const MAX_COORD = 1e6;
const within = (coord: number): number => Math.max(-MAX_COORD, Math.min(MAX_COORD, coord));

const ALPHA_MIN = 0.001;
/** From 1 to `ALPHA_MIN` in 300 ticks. */
const ALPHA_DECAY = 1 - ALPHA_MIN ** (1 / 300);
/** A layout in which every node is known only settles its last bit. */
const ALPHA_WARM = 0.03;
const ALPHA_DRAG = 0.3;

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), state | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Force layout: nodes push each other away, links are springs, and everything is drawn a little to the origin. The same
 * graph, seed and known places always give the same picture, in whatever order nodes and edges come.
 *
 * Indices are those of `nodes`. Inside, nodes are numbered by the order of their ids, so that the order of a list that
 * has the newest document first does not change the picture.
 */
export class GraphLayout {
	readonly #count: number;
	/** The inner number of each node. */
	readonly #slots: Int32Array;
	readonly #x: Float64Array;
	readonly #y: Float64Array;
	readonly #vx: Float64Array;
	readonly #vy: Float64Array;
	readonly #pinned: Uint8Array;
	readonly #positions: Float32Array;
	/** Two inner numbers for each spring. */
	readonly #springs: Int32Array;
	readonly #rest: Float64Array;
	readonly #strength: Float64Array;
	/** The part of a spring's pull that its second end takes. The end with fewer links moves more. */
	readonly #bias: Float64Array;
	readonly #tree: Quadtree;
	#alpha: number;

	constructor({ nodes, edges, positions, seed }: GraphLayoutInput) {
		const count = nodes.length;
		const random = mulberry32(seed ?? count);
		const order = nodes.map((_, i) => i).sort((a, b) => (nodes[a]!.id < nodes[b]!.id ? -1 : 1));
		const slotOf = new Map(order.map((index, slot) => [nodes[index]!.id, slot]));
		if (slotOf.size !== count) throw new Error("Two nodes of the graph have the same id");
		this.#count = count;
		this.#slots = Int32Array.from(nodes, ({ id }) => slotOf.get(id)!);
		this.#x = new Float64Array(count);
		this.#y = new Float64Array(count);
		this.#vx = new Float64Array(count);
		this.#vy = new Float64Array(count);
		this.#pinned = new Uint8Array(count);
		this.#positions = new Float32Array(count * 2);

		// Links both ways are one spring.
		const pairs = new Map<number, [number, number]>();
		for (const { source, target } of cleanEdges(nodes, edges)) {
			const [a, b] = [slotOf.get(source)!, slotOf.get(target)!];
			pairs.set(Math.min(a, b) * count + Math.max(a, b), [Math.min(a, b), Math.max(a, b)]);
		}
		const springs = [...pairs].sort(([a], [b]) => a - b).map(([, pair]) => pair);
		const near: number[][] = Array.from({ length: count }, () => []);
		for (const [a, b] of springs) {
			near[a]!.push(b);
			near[b]!.push(a);
		}
		const degree = (slot: number): number => near[slot]!.length;
		this.#springs = Int32Array.from(springs.flat());
		// Around a node with many links there must be room for all of them.
		this.#rest = Float64Array.from(springs, ([a, b]) => REST * (1 + 0.08 * Math.sqrt(Math.max(degree(a), degree(b)) - 1)));
		this.#strength = Float64Array.from(springs, ([a, b]) => 1 / Math.min(degree(a), degree(b)));
		this.#bias = Float64Array.from(springs, ([a, b]) => degree(a) / (degree(a) + degree(b)));

		const known = this.#place(
			order.map((index) => positions?.get(nodes[index]!.id)),
			near,
			random,
		);
		this.#alpha = count === 0 ? 0 : ALPHA_WARM + (1 - ALPHA_WARM) * Math.sqrt(1 - known / count);
		this.#tree = new Quadtree(this.#x, this.#y, random);
		this.#publish();
	}

	/** Gives every node its first place, and returns how many had one before. */
	#place(before: readonly (Point | undefined)[], near: readonly number[][], random: () => number): number {
		const placed = new Uint8Array(this.#count);
		const put = (slot: number, x: number, y: number): void => {
			this.#x[slot] = within(x);
			this.#y[slot] = within(y);
			placed[slot] = 1;
		};
		before.forEach((at, slot) => {
			if (at && Number.isFinite(at.x) && Number.isFinite(at.y)) put(slot, at.x, at.y);
		});
		const known = placed.reduce((sum, one) => sum + one, 0);
		for (let slot = 0; slot < this.#count; slot++) {
			if (placed[slot]) continue;
			const beside = known === 0 ? undefined : near[slot]!.find((other) => placed[other]);
			// Without a neighbour that stands, a place on a spiral around the origin, where the spots are evenly spread.
			const angle = beside === undefined ? slot * GOLDEN_ANGLE : random() * 2 * Math.PI;
			const radius = beside === undefined ? (REST / 2) * Math.sqrt(slot + random()) : REST;
			const from = beside === undefined ? { x: 0, y: 0 } : { x: this.#x[beside]!, y: this.#y[beside]! };
			put(slot, from.x + Math.cos(angle) * radius, from.y + Math.sin(angle) * radius);
		}
		return known;
	}

	#publish(): void {
		for (let i = 0; i < this.#count; i++) {
			this.#positions[2 * i] = this.#x[this.#slots[i]!]!;
			this.#positions[2 * i + 1] = this.#y[this.#slots[i]!]!;
		}
	}

	/** Goes on by so many ticks, or fewer when the layout settles. */
	step(iterations = 1): void {
		for (let i = 0; i < iterations && !this.isSettled(); i++) this.#tick();
		this.#publish();
	}

	#tick(): void {
		const [x, y, vx, vy] = [this.#x, this.#y, this.#vx, this.#vy];
		const alpha = (this.#alpha *= 1 - ALPHA_DECAY);
		for (let i = 0; i < this.#rest.length; i++) {
			const [a, b] = [this.#springs[2 * i]!, this.#springs[2 * i + 1]!];
			const dx = x[b]! + vx[b]! - x[a]! - vx[a]!;
			const dy = y[b]! + vy[b]! - y[a]! - vy[a]!;
			// Ends in one place have no direction. Repulsion parts them.
			const length = Math.sqrt(dx * dx + dy * dy) || 1;
			const pull = ((length - this.#rest[i]!) / length) * this.#strength[i]! * alpha;
			const bias = this.#bias[i]!;
			vx[b]! -= dx * pull * bias;
			vy[b]! -= dy * pull * bias;
			vx[a]! += dx * pull * (1 - bias);
			vy[a]! += dy * pull * (1 - bias);
		}
		this.#tree.build();
		for (let i = 0; i < this.#count; i++) {
			if (this.#pinned[i]) {
				vx[i] = vy[i] = 0;
				continue;
			}
			this.#tree.repulsion(i);
			const nextX = (vx[i]! + (this.#tree.fx * REPULSION - x[i]! * GRAVITY) * alpha) * DAMPING;
			const nextY = (vy[i]! + (this.#tree.fy * REPULSION - y[i]! * GRAVITY) * alpha) * DAMPING;
			const slower = Math.min(1, MAX_STEP / Math.sqrt(nextX * nextX + nextY * nextY));
			vx[i] = nextX * slower;
			vy[i] = nextY * slower;
		}
		// Only now, so that every node was pushed from where the others stood when the tree was built.
		for (let i = 0; i < this.#count; i++) {
			x[i] = within(x[i]! + vx[i]!);
			y[i] = within(y[i]! + vy[i]!);
		}
	}

	/**
	 * Holds a node at a place, and wakes the layout so that the others follow. Call it again for every move of a drag. A
	 * place that is no number changes nothing.
	 */
	pinNode(index: number, x: number, y: number): void {
		const slot = this.#slot(index);
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		this.#positions[2 * index] = this.#x[slot] = within(x);
		this.#positions[2 * index + 1] = this.#y[slot] = within(y);
		this.#pinned[slot] = 1;
		this.#wake();
	}

	/** Lets a node go, and wakes the layout so that it finds its place. */
	unpinNode(index: number): void {
		const slot = this.#slot(index);
		if (!this.#pinned[slot]) return;
		this.#pinned[slot] = 0;
		this.#wake();
	}

	#slot(index: number): number {
		const slot = this.#slots[index];
		if (slot === undefined) throw new RangeError(`The graph has no node ${index}`);
		return slot;
	}
	#wake(): void {
		this.#alpha = Math.max(this.#alpha, ALPHA_DRAG);
	}

	isSettled(): boolean {
		return this.#alpha < ALPHA_MIN;
	}

	/** x and y of each node in turn. It is the same array at every call, and `step` and `pinNode` write into it. */
	getPositions(): Float32Array {
		return this.#positions;
	}

	/** The box around the middles of all nodes, or null without nodes. */
	getBounds(): Box | null {
		if (this.#count === 0) return null;
		let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
		for (let i = 0; i < this.#positions.length; i += 2) {
			left = Math.min(left, this.#positions[i]!);
			right = Math.max(right, this.#positions[i]!);
			top = Math.min(top, this.#positions[i + 1]!);
			bottom = Math.max(bottom, this.#positions[i + 1]!);
		}
		return { x: left, y: top, w: right - left, h: bottom - top };
	}
}

/** The places of a layout by id, to keep for the next one. */
export const positionsById = (nodes: readonly { id: string }[], positions: Float32Array): Map<string, Point> =>
	new Map(nodes.map(({ id }, i) => [id, { x: positions[2 * i]!, y: positions[2 * i + 1]! }]));
