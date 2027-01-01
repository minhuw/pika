/** Runs the layout of a graph in a worker, or on the page where there are no workers, and remembers where nodes stood. */

import type { Point } from "@pika/docs-canvas";
import { createGraphLayoutWorkerHandler, type GraphLayoutFrame, type GraphLayoutRequest } from "@pika/docs-canvas/graph";

export interface LayoutRunner {
	send(request: GraphLayoutRequest): void;
	stop(): void;
}

function runHere(onFrame: (frame: GraphLayoutFrame) => void): LayoutRunner {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return {
		send: createGraphLayoutWorkerHandler({
			post: onFrame,
			schedule: (run, ms) => {
				timer = setTimeout(run, ms);
			},
		}),
		stop: () => clearTimeout(timer),
	};
}

export function startLayout(onFrame: (frame: GraphLayoutFrame) => void): LayoutRunner {
	if (typeof Worker === "undefined") return runHere(onFrame);
	const worker = new Worker(new URL("./graph.worker.ts", import.meta.url), { type: "module", name: "graph" });
	/** The last graph and the nodes held in it, for the page to go on with when the worker did not load. */
	let graph: GraphLayoutRequest | undefined;
	const pins = new Map<number, GraphLayoutRequest>();
	let here: LayoutRunner | undefined;
	worker.onmessage = ({ data }: MessageEvent<GraphLayoutFrame>) => onFrame(data);
	worker.onerror = (event) => {
		console.error("pika: the worker of the graph failed, so the page lays it out", event.message);
		worker.terminate();
		here ??= runHere(onFrame);
		if (graph) here.send(graph);
		for (const pin of pins.values()) here.send(pin);
	};
	return {
		send(request) {
			if (request.op === "init") {
				graph = request;
				pins.clear();
			} else if (request.op === "pin") pins.set(request.index, request);
			else pins.delete(request.index);
			if (here) here.send(request);
			else worker.postMessage(request);
		},
		stop() {
			worker.onmessage = null;
			worker.onerror = null;
			worker.terminate();
			here?.stop();
		},
	};
}

type Places = ReadonlyMap<string, Point>;
interface KeptGraph {
	/** Also of nodes that are not in the graph just now, such as those two links away. */
	places: Places;
	pins: Places;
}
/** The last graphs, so that one opens again as it was left. */
const KEPT_GRAPHS = 12;
const kept = new Map<string, KeptGraph>();
export const keptGraph = (name: string): KeptGraph => kept.get(name) ?? { places: new Map(), pins: new Map() };
export function keepGraph(name: string, { places, pins }: KeptGraph): void {
	const all = new Map([...keptGraph(name).places, ...places]);
	kept.delete(name);
	kept.set(name, { places: all, pins: new Map(pins) });
	if (kept.size > KEPT_GRAPHS) kept.delete(kept.keys().next().value!);
}
