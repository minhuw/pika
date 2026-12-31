import type { GraphEdgeInput, GraphNodeInput } from "../../src/graph/index.ts";

/** Numbers from 0 to 1, the same ones at every run. */
export function randomFrom(seed: number): () => number {
	let state = seed;
	return () => (state = (state * 16807) % 2147483647) / 2147483647;
}

/** Notes with links that favour a few of them. */
export function vault(count: number, links: number): { nodes: GraphNodeInput[]; edges: GraphEdgeInput[] } {
	const random = randomFrom(count + 1);
	return {
		nodes: Array.from({ length: count }, (_, i) => ({ id: `n${i}`, title: `Note ${i}` })),
		edges: Array.from({ length: links }, () => ({
			source: `n${Math.floor(random() * count)}`,
			target: `n${Math.floor(random() ** 3 * count)}`,
		})),
	};
}
