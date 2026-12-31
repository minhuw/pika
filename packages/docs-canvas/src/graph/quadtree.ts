/** A cell stands for all its bodies when it looks smaller than this from where the force is wanted. */
const THETA = 0.7;
/** Below this depth bodies share a leaf as a chain, so points in one place do not split cells for ever. */
const MAX_DEPTH = 24;
/** Nearer than this, repulsion does not grow any more. */
const NEAR = 4;
const COINCIDENT = 1e-6;

/**
 * Barnes-Hut quadtree over bodies of equal weight. It lives in flat arrays that are used again for every build, and
 * neither the build nor the sum recurses.
 */
export class Quadtree {
	/** Four for each cell: 0 is empty, a positive number a cell, and a negative one the body `-n - 1`. */
	#children = new Int32Array(0);
	#mass = new Float64Array(0);
	#centreX = new Float64Array(0);
	#centreY = new Float64Array(0);
	/** Square of the side of each cell, divided by the square of theta. */
	#reach = new Float64Array(0);
	#cells = 0;
	/** The next body in the same leaf, or -1. */
	readonly #next: Int32Array;
	/** A cell takes itself off and puts at most four on, so there are three more for every level. */
	readonly #stack = new Int32Array(3 * (MAX_DEPTH + 2) + 1);
	readonly #random: () => number;
	readonly #x: Float64Array;
	readonly #y: Float64Array;
	/** The result of `repulsion`. */
	fx = 0;
	fy = 0;

	/** Reads the places of the bodies from `x` and `y` at every `build`. `random` gives a way apart for bodies in one place. */
	constructor(x: Float64Array, y: Float64Array, random: () => number) {
		this.#x = x;
		this.#y = y;
		this.#random = random;
		this.#next = new Int32Array(x.length);
		this.#grow(Math.max(16, x.length * 2));
	}

	#grow(cells: number): void {
		const larger = <T extends Int32Array | Float64Array>(to: T, from: T): T => {
			to.set(from);
			return to;
		};
		this.#children = larger(new Int32Array(cells * 4), this.#children);
		this.#mass = larger(new Float64Array(cells), this.#mass);
		this.#centreX = larger(new Float64Array(cells), this.#centreX);
		this.#centreY = larger(new Float64Array(cells), this.#centreY);
		this.#reach = larger(new Float64Array(cells), this.#reach);
	}

	#cell(half: number): number {
		if (this.#cells === this.#mass.length) this.#grow(this.#cells * 2);
		const cell = this.#cells++;
		this.#children.fill(0, cell * 4, cell * 4 + 4);
		this.#reach[cell] = (2 * half * (2 * half)) / (THETA * THETA);
		return cell;
	}

	build(): void {
		const [x, y] = [this.#x, this.#y];
		let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
		for (let i = 0; i < x.length; i++) {
			left = Math.min(left, x[i]!);
			right = Math.max(right, x[i]!);
			top = Math.min(top, y[i]!);
			bottom = Math.max(bottom, y[i]!);
		}
		this.#cells = 0;
		const half = Math.max(right - left, bottom - top, 1) / 2;
		this.#cell(half);
		for (let i = 0; i < x.length; i++) this.#insert(i, (left + right) / 2, (top + bottom) / 2, half);
		this.#weigh();
	}

	#insert(body: number, midX: number, midY: number, half: number): void {
		const [x, y] = [this.#x, this.#y];
		const [px, py] = [x[body]!, y[body]!];
		this.#next[body] = -1;
		let cell = 0;
		for (let depth = 0; ; depth++) {
			const slot = cell * 4 + (px >= midX ? 1 : 0) + (py >= midY ? 2 : 0);
			const child = this.#children[slot]!;
			if (child === 0) {
				this.#children[slot] = -body - 1;
				return;
			}
			if (child < 0 && depth === MAX_DEPTH) {
				this.#next[body] = -child - 1;
				this.#children[slot] = -body - 1;
				return;
			}
			half /= 2;
			midX += px >= midX ? half : -half;
			midY += py >= midY ? half : -half;
			if (child > 0) {
				cell = child;
				continue;
			}
			// The leaf becomes a cell, and the body that was in it goes one level down.
			const other = -child - 1;
			cell = this.#cell(half);
			this.#children[slot] = cell;
			this.#children[cell * 4 + (x[other]! >= midX ? 1 : 0) + (y[other]! >= midY ? 2 : 0)] = child;
		}
	}

	/** A cell always comes after the one that holds it, so going backwards every child is weighed before its parent. */
	#weigh(): void {
		for (let cell = this.#cells - 1; cell >= 0; cell--) {
			let [mass, sumX, sumY] = [0, 0, 0];
			for (let slot = cell * 4; slot < cell * 4 + 4; slot++) {
				const child = this.#children[slot]!;
				if (child > 0) {
					mass += this.#mass[child]!;
					sumX += this.#centreX[child]! * this.#mass[child]!;
					sumY += this.#centreY[child]! * this.#mass[child]!;
				} else if (child < 0) {
					for (let body = -child - 1; body >= 0; body = this.#next[body]!) {
						mass++;
						sumX += this.#x[body]!;
						sumY += this.#y[body]!;
					}
				}
			}
			this.#mass[cell] = mass;
			this.#centreX[cell] = sumX / mass;
			this.#centreY[cell] = sumY / mass;
		}
	}

	/** Sums the push of all other bodies on this one into `fx` and `fy`, each as 1 / distance. Returns how many terms the sum had. */
	repulsion(body: number): number {
		// Read once: this is the innermost loop of the layout.
		const [stack, children, next, reach] = [this.#stack, this.#children, this.#next, this.#reach];
		const [mass, centreX, centreY, x, y] = [this.#mass, this.#centreX, this.#centreY, this.#x, this.#y];
		const px = x[body]!;
		const py = y[body]!;
		let fx = 0;
		let fy = 0;
		let terms = 0;
		let top = 1;
		stack[0] = 0;
		while (top > 0) {
			const cell = stack[--top]!;
			const dx = px - centreX[cell]!;
			const dy = py - centreY[cell]!;
			const square = dx * dx + dy * dy;
			// Theta is below 1 / sqrt(2), so a cell that holds the body itself is never far enough.
			if (reach[cell]! < square) {
				const push = mass[cell]! / Math.max(square, NEAR * NEAR);
				fx += dx * push;
				fy += dy * push;
				terms++;
				continue;
			}
			for (let slot = cell * 4; slot < cell * 4 + 4; slot++) {
				const child = children[slot]!;
				if (child > 0) stack[top++] = child;
				else if (child < 0) {
					for (let other = -child - 1; other >= 0; other = next[other]!) {
						if (other === body) continue;
						const ax = px - x[other]!;
						const ay = py - y[other]!;
						const distance = Math.sqrt(ax * ax + ay * ay);
						if (distance < COINCIDENT) {
							const angle = this.#random() * 2 * Math.PI;
							fx += Math.cos(angle) / NEAR;
							fy += Math.sin(angle) / NEAR;
						} else {
							const push = 1 / (distance * Math.max(distance, NEAR));
							fx += ax * push;
							fy += ay * push;
						}
						terms++;
					}
				}
			}
		}
		this.fx = fx;
		this.fy = fy;
		return terms;
	}
}
