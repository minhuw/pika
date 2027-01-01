/** Places the nodes of a graph, away from the page: one tick for 5,000 of them is longer than a frame. */
import { createGraphLayoutWorkerHandler, type GraphLayoutFrame, type GraphLayoutRequest } from "@pika/docs-canvas/graph";

interface WorkerScope {
	onmessage: ((event: MessageEvent<GraphLayoutRequest>) => void) | null;
	postMessage(frame: GraphLayoutFrame, transfer: Transferable[]): void;
}
const scope = globalThis as unknown as WorkerScope;
const handle = createGraphLayoutWorkerHandler({ post: (frame, transfer) => scope.postMessage(frame, transfer) });
scope.onmessage = ({ data }) => handle(data);
