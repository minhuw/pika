// Deterministic PRNG (xoshiro256**) and discrete distributions matching examples/perf/rng.rs.

const MASK64 = 0xFFFF_FFFF_FFFF_FFFFn;
const INV_2_53 = 1 / 2 ** 53;

function rotl64(x: bigint, k: number): bigint {
	const shift = BigInt(k);
	return ((x << shift) | (x >> (64n - shift))) & MASK64;
}

function splitmix(state: bigint): [bigint, bigint] {
	const next = (state + 0x9E37_79B9_7F4A_7C15n) & MASK64;
	let z = next;
	z = ((z ^ (z >> 30n)) * 0xBF58_476D_1CE4_E5B9n) & MASK64;
	z = ((z ^ (z >> 27n)) * 0x94D0_49BB_1331_11EBn) & MASK64;
	z = (z ^ (z >> 31n)) & MASK64;
	return [z, next];
}

const HEX_CHARS = "0123456789abcdef";

export class Rng {
	private s0: bigint;
	private s1: bigint;
	private s2: bigint;
	private s3: bigint;

	constructor(seed: bigint) {
		let state = seed & MASK64;
		[this.s0, state] = splitmix(state);
		[this.s1, state] = splitmix(state);
		[this.s2, state] = splitmix(state);
		[this.s3, state] = splitmix(state);
	}

	static fork(seed: bigint, n: number | bigint): Rng {
		const mixed = rotl64((BigInt(n) * 0xA24B_AED4_963E_E407n) & MASK64, 17);
		return new Rng((seed ^ mixed) & MASK64);
	}

	u64(): bigint {
		const result = (rotl64((this.s1 * 5n) & MASK64, 7) * 9n) & MASK64;
		const t = (this.s1 << 17n) & MASK64;
		this.s2 = (this.s2 ^ this.s0) & MASK64;
		this.s3 = (this.s3 ^ this.s1) & MASK64;
		this.s1 = (this.s1 ^ this.s2) & MASK64;
		this.s0 = (this.s0 ^ this.s3) & MASK64;
		this.s2 = (this.s2 ^ t) & MASK64;
		this.s3 = rotl64(this.s3, 45);
		return result;
	}

	/** Uniform in [0, 1). */
	f64(): number {
		return Number(this.u64() >> 11n) * INV_2_53;
	}

	/** Uniform integer in [0, n). */
	below(n: number): number {
		if (n <= 0) return 0;
		return Number(((this.u64() >> 32n) * BigInt(n)) >> 32n);
	}

	/** Uniform integer in [lo, hi]. */
	range(lo: number, hi: number): number {
		return lo + Math.floor(this.f64() * (hi - lo + 1));
	}

	chance(p: number): boolean {
		return this.f64() < p;
	}

	pick<T>(items: readonly T[]): T {
		return items[this.below(items.length)]!;
	}

	normal(): number {
		const u1 = Math.max(this.f64(), 1e-300);
		const u2 = this.f64();
		return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
	}

	/** Log-normal with the given median and log-space sigma. */
	lognormal(median: number, sigma: number): number {
		return median * Math.exp(sigma * this.normal());
	}

	hex(len: number): string {
		let out = "";
		for (let i = 0; i < len; i++) {
			out += HEX_CHARS[this.below(16)];
		}
		return out;
	}

	uuid(): string {
		const h = this.hex(32);
		return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
	}
}

/** Vose's alias method: O(1) sampling from a fixed discrete distribution. */
export class Alias {
	private readonly prob: Float64Array;
	private readonly alias: Uint32Array;

	constructor(weights: readonly number[]) {
		const n = weights.length;
		let total = 0;
		for (const w of weights) total += w;
		const scaled = new Float64Array(n);
		const small: number[] = [];
		const large: number[] = [];
		for (let i = 0; i < n; i++) {
			const s = (weights[i]! * n) / total;
			scaled[i] = s;
			if (s < 1.0) small.push(i);
			else large.push(i);
		}
		this.prob = new Float64Array(n);
		this.alias = new Uint32Array(n);
		while (small.length > 0 && large.length > 0) {
			const s = small.pop()!;
			const l = large[large.length - 1]!;
			this.prob[s] = scaled[s]!;
			this.alias[s] = l;
			scaled[l] = scaled[l]! - (1.0 - scaled[s]!);
			if (scaled[l]! < 1.0) {
				large.pop();
				small.push(l);
			}
		}
		for (const i of small) this.prob[i] = 1.0;
		for (const i of large) this.prob[i] = 1.0;
	}

	static zipf(n: number, s: number): Alias {
		const weights = new Array<number>(n);
		for (let r = 1; r <= n; r++) {
			weights[r - 1] = 1.0 / Math.pow(r, s);
		}
		return new Alias(weights);
	}

	sample(rng: Rng): number {
		const i = rng.below(this.prob.length);
		return rng.f64() < this.prob[i]! ? i : this.alias[i]!;
	}
}
