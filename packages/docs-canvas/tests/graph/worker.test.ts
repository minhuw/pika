import { expect, it } from "vitest";
import { createGraphLayoutWorkerHandler, type GraphLayoutFrame } from "../../src/graph/index.ts";
import { vault } from "./vault.ts";

/** The worker with a clock that goes on by `cost` ms each time it is read. */
function worker(cost: number) {
	const frames: GraphLayoutFrame[] = [];
	const waiting: (() => void)[] = [];
	let time = 0;
	const handle = createGraphLayoutWorkerHandler({
		post: (frame, transfer) => {
			expect(transfer).toEqual([frame.positions.buffer]);
			// As in a real worker, the sender loses what it hands over.
			frames.push(structuredClone(frame, { transfer }));
		},
		schedule: (run) => waiting.push(run),
		now: () => (time += cost),
	});
	const turn = (): void => waiting.shift()!();
	return { frames, waiting, handle, turn };
}

it("sends frames until the layout settles, then rests until a node is dragged", () => {
	const { frames, waiting, handle, turn } = worker(1);
	handle({ op: "init", graph: 1, ...vault(30, 40) });
	while (waiting.length > 0) turn();
	expect(frames.length).toBeGreaterThan(5);
	expect(frames.map(({ settled }) => settled).lastIndexOf(false)).toBe(frames.length - 2);
	expect(frames.at(-1)).toMatchObject({ graph: 1, settled: true });
	expect(frames.at(-1)!.positions).toHaveLength(60);

	const before = frames.length;
	handle({ op: "pin", graph: 1, index: 3, x: 500, y: -20 });
	handle({ op: "pin", graph: 1, index: 3, x: 510, y: -20 });
	expect(waiting).toHaveLength(1);
	turn();
	expect(frames).toHaveLength(before + 1);
	expect([...frames.at(-1)!.positions.slice(6, 8)]).toEqual([510, -20]);
	expect(frames.at(-1)!.settled).toBe(false);
	handle({ op: "unpin", graph: 1, index: 3 });
	turn();
	expect(frames.at(-1)!.positions[6]).not.toBe(510);
});

it("goes over to a new graph, and ignores a drag of the earlier one", () => {
	const { frames, waiting, handle, turn } = worker(20);
	handle({ op: "pin", graph: 1, index: 0, x: 0, y: 0 });
	expect(waiting).toHaveLength(0);
	handle({ op: "init", graph: 1, ...vault(50, 40) });
	turn();
	handle({ op: "init", graph: 2, nodes: [{ id: "a" }], edges: [] });
	handle({ op: "pin", graph: 1, index: 40, x: 0, y: 0 });
	expect(waiting).toHaveLength(1);
	turn();
	expect(frames.at(-1)).toMatchObject({ graph: 2 });
	expect(frames.at(-1)!.positions).toHaveLength(2);
});

it("answers for a graph without nodes", () => {
	const { frames, waiting, handle, turn } = worker(1);
	handle({ op: "init", graph: 1, nodes: [], edges: [] });
	turn();
	expect(waiting).toHaveLength(0);
	expect(frames).toEqual([{ op: "frame", graph: 1, positions: new Float32Array(0), bounds: null, settled: true }]);
});
