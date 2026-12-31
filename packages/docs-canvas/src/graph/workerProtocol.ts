import type { Box } from "../geometry.ts";
import { GraphLayout, type GraphLayoutInput } from "./layout.ts";

/** To the worker. `graph` is a number the page gives each graph; a drag of an earlier graph is ignored. */
export type GraphLayoutRequest =
	| ({ op: "init"; graph: number } & GraphLayoutInput)
	| { op: "pin"; graph: number; index: number; x: number; y: number }
	| { op: "unpin"; graph: number; index: number };

/** From the worker. Drop it when `graph` is not the present one, for its positions belong to other nodes. */
export interface GraphLayoutFrame {
	op: "frame";
	graph: number;
	/** x and y of each node in turn, in the order of `nodes`. The page owns the array. */
	positions: Float32Array<ArrayBuffer>;
	bounds: Box | null;
	/** No more frames come until a node is pinned or let go. */
	settled: boolean;
}

export interface GraphLayoutWorkerPort {
	post(frame: GraphLayoutFrame, transfer: Transferable[]): void;
	/** `setTimeout` and `performance.now` unless given. */
	schedule?(run: () => void, ms: number): void;
	now?(): number;
}

const FRAME_MS = 16;
/** Work in one frame. The rest of it is for messages. */
const WORK_MS = 12;

/**
 * The whole worker, apart from its two lines of wiring:
 *
 *     const handle = createGraphLayoutWorkerHandler({ post: (frame, transfer) => postMessage(frame, transfer) });
 *     onmessage = (event) => handle(event.data);
 *
 * A new graph settles as fast as it can. After a node was dragged there is one tick for each frame, so that the others
 * follow smoothly.
 */
export function createGraphLayoutWorkerHandler(port: GraphLayoutWorkerPort): (request: GraphLayoutRequest) => void {
	const schedule = port.schedule ?? ((run, ms) => void setTimeout(run, ms));
	const now = port.now ?? (() => performance.now());
	let current: { graph: number; layout: GraphLayout; dragged: boolean } | undefined;
	let waiting = false;

	const frame = (): void => {
		waiting = false;
		const { graph, layout, dragged } = current!;
		const start = now();
		do layout.step();
		while (!dragged && !layout.isSettled() && now() - start < WORK_MS);
		const positions = new Float32Array(layout.getPositions());
		const settled = layout.isSettled();
		port.post({ op: "frame", graph, positions, bounds: layout.getBounds(), settled }, [positions.buffer]);
		if (!settled) wake(Math.max(0, FRAME_MS - (now() - start)));
	};
	const wake = (ms: number): void => {
		if (waiting) return;
		waiting = true;
		schedule(frame, ms);
	};

	return (request) => {
		if (request.op === "init") {
			current = { graph: request.graph, layout: new GraphLayout(request), dragged: false };
			wake(0);
			return;
		}
		if (request.graph !== current?.graph) return;
		current.dragged = true;
		if (request.op === "pin") current.layout.pinNode(request.index, request.x, request.y);
		else current.layout.unpinNode(request.index);
		wake(0);
	};
}
