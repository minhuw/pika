/** The graph of the library: how it is laid out, looked around in, filtered, and read as a list. */
import type { GraphLayoutFrame, GraphLayoutRequest } from "@pika/docs-canvas/graph";
import { filterGraph } from "@pika/docs-canvas/graph";
import { sourceOf, textModule } from "@pika/docs-text";
import { DocumentError, type DocumentGraph, type DocumentLinks, type DocumentsClient } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { withLibrary } from "../src/documents/dev/memoryLibrary";
import { GraphCanvas } from "../src/documents/GraphCanvas";
import { keepGraph, keptGraph, startLayout } from "../src/documents/graphLayout";
import { graphAround, graphOfLibrary, type LibraryGraph } from "../src/documents/graphModel";
import { GraphStage } from "../src/documents/graphStage";
import textMode from "../src/documents/modes/text";
import { SidebarContent } from "../src/nodes/chrome/SidebarColumn";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { createCanvas2dStub } from "./setup";
import { renderWithApi } from "./support/render";

const COLUMN = { open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} };
const [WIDTH, HEIGHT, LIST_HEIGHT] = [800, 600, 280];

const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const el = (selector: string) =>
	waitFor(() => {
		const found = q(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (target: string | Element) => {
	const at = typeof target === "string" ? await el(target) : target;
	await act(async () => void fireEvent.click(at));
};
const button = (name: string) => all("button").find((each) => (each.getAttribute("aria-label") ?? each.textContent) === name)!;
const frames = (count = 2) =>
	act(async () => {
		for (let i = 0; i < count; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
	});

/** What the last picture has: the words, and the colours of fills and lines. */
interface Drawn {
	labels: Map<string, { x: number; y: number }>;
	fills: string[];
	strokes: { color: string; isDashed: boolean }[];
}
let drawn: Drawn;
let pictures: number;
const empty = (): Drawn => ({ labels: new Map(), fills: [], strokes: [] });

/** jsdom has no layout: the canvas and the list get a size, and the canvas keeps what is drawn. */
beforeEach(() => {
	drawn = empty();
	pictures = 0;
	let isDashed = false;
	const ctx = createCanvas2dStub();
	Object.assign(ctx, {
		setLineDash: (dash: number[]) => {
			isDashed = dash.length > 0;
		},
		strokeText: () => {},
		fillRect: () => {
			pictures += 1;
			drawn = empty();
			drawn.fills.push(String(ctx.fillStyle));
		},
		fill: () => void drawn.fills.push(String(ctx.fillStyle)),
		stroke: () => void drawn.strokes.push({ color: String(ctx.strokeStyle), isDashed }),
		fillText: (text: string, x: number, y: number) => void drawn.labels.set(text, { x, y }),
	});
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
	const size = (property: "clientWidth" | "clientHeight" | "scrollHeight", of: (element: HTMLElement) => number) =>
		vi.spyOn(HTMLElement.prototype, property, "get").mockImplementation(function (this: HTMLElement) {
			return of(this);
		});
	const isList = (element: HTMLElement) => element.matches("[role=listbox]");
	size("clientWidth", (element) => (element.matches("canvas") ? WIDTH : 0));
	size("clientHeight", (element) => (element.matches("canvas") ? HEIGHT : isList(element) ? LIST_HEIGHT : 0));
	size("scrollHeight", (element) => (isList(element) ? Number.parseFloat((element.firstElementChild as HTMLElement).style.height) : 0));
});
afterEach(() => vi.unstubAllGlobals());

/** Just inside the lower edge of a node: its label begins 5 px below it and is 16 px high. */
const nodeAt = (title: string) => {
	const label = drawn.labels.get(title);
	if (!label) throw new Error(`${title} is not drawn: ${[...drawn.labels.keys()].join(", ")}`);
	return { clientX: label.x, clientY: label.y - 14 };
};
const canvas = () => document.querySelector("canvas")!;
const pointer = (type: "pointerDown" | "pointerMove" | "pointerUp" | "pointerCancel", at: { clientX: number; clientY: number }) =>
	act(async () => void fireEvent[type](canvas(), { pointerId: 1, button: 0, ...at }));
const press = async (at: { clientX: number; clientY: number }) => {
	await pointer("pointerDown", at);
	await pointer("pointerUp", at);
	await frames();
};
const drag = async (
	from: { clientX: number; clientY: number },
	dx: number,
	dy: number,
	end: "pointerUp" | "pointerCancel" = "pointerUp",
) => {
	const to = { clientX: from.clientX + dx, clientY: from.clientY + dy };
	await pointer("pointerDown", from);
	await pointer("pointerMove", { clientX: from.clientX + dx / 2, clientY: from.clientY + dy / 2 });
	await pointer("pointerMove", to);
	await pointer(end, to);
	await frames();
	return to;
};

/** A worker that says nothing by itself. */
class FakeWorker {
	static made: FakeWorker[] = [];
	onmessage: ((event: { data: GraphLayoutFrame }) => void) | null = null;
	onerror: ((event: { message: string }) => void) | null = null;
	sent: GraphLayoutRequest[] = [];
	isTerminated = false;
	constructor() {
		FakeWorker.made.push(this);
	}
	postMessage(request: GraphLayoutRequest): void {
		this.sent.push(structuredClone(request));
	}
	terminate(): void {
		this.isTerminated = true;
	}
	get graph(): number {
		return this.sent.findLast(({ op }) => op === "init")!.graph;
	}
	answer(positions: number[], settled: boolean, graph = this.graph): void {
		this.onmessage?.({ data: { op: "frame", graph, positions: new Float32Array(positions), bounds: null, settled } });
	}
}
const fakeWorkers = () => {
	FakeWorker.made = [];
	vi.stubGlobal("Worker", FakeWorker);
	return () => FakeWorker.made.at(-1)!;
};

const libraryGraph = (
	titles: readonly string[],
	edges: readonly (readonly [string, string])[] = [],
	missing: readonly string[] = [],
): LibraryGraph =>
	graphOfLibrary({
		nodes: titles.map((title) => ({ id: title, title, type: "text", folder: "", tags: [], updatedAt: 1 })),
		unresolved: missing.map((title) => ({ title, normTitle: title, count: 1 })),
		edges: edges.map(([source, target]) => ({ source, target, resolved: !missing.includes(target) })),
		folders: [],
		tags: [],
		backfillPending: false,
	});

let names = 0;
const newName = () => `test:${++names}`;
/** The canvas on a graph whose places are known, with a worker that does not move them. */
function showGraph(graph: LibraryGraph, places: Record<string, [number, number]>, props: Partial<ComponentProps<typeof GraphCanvas>> = {}) {
	const worker = fakeWorkers();
	const name = newName();
	keepGraph(name, { places: new Map(Object.entries(places).map(([key, [x, y]]) => [key, { x, y }])), pins: new Map() });
	const onOpen = vi.fn();
	let change!: (next: Partial<ComponentProps<typeof GraphCanvas>>) => void;
	function Harness() {
		const [now, setNow] = useState(props);
		change = (next) => setNow((before) => ({ ...before, ...next }));
		const shown = now.graph ?? graph;
		return (
			<GraphCanvas
				name={name}
				label="Graph"
				graph={shown}
				shown={filterGraph(shown.nodes, shown.edges, {})}
				scope="all"
				onOpen={onOpen}
				{...now}
			/>
		);
	}
	const view = renderWithApi(<Harness />, (async () => new Response("{}")) as typeof fetch);
	return { name, worker, onOpen, view, change: (next: Parameters<typeof change>[0]) => act(async () => change(next)) };
}

describe("names of nodes", () => {
	it("keep a title that reads like the id of a document apart from that document, and never cut a title", () => {
		const long = "x".repeat(201);
		const data: DocumentGraph = {
			nodes: [{ id: "doc_a", title: "A", type: "text", folder: "", tags: [], updatedAt: 1 }],
			unresolved: [
				{ title: "doc_a", normTitle: "doc_a", count: 1 },
				{ title: "doc:doc_a", normTitle: "doc:doc_a", count: 1 },
				{ title: long.slice(0, 160), normTitle: long, count: 1, ambiguous: true },
			],
			edges: ["doc_a", "doc:doc_a", long].map((target) => ({ source: "doc_a", target, resolved: false })),
			folders: [],
			tags: [],
			backfillPending: false,
		};
		const { nodes, edges, targets } = graphOfLibrary(data);
		expect(new Set(nodes.map(({ id }) => id)).size).toBe(4);
		// Each of the three links leads to its own title, and none back to the document.
		expect(filterGraph(nodes, edges, {}).edges.map(({ target }) => target)).toEqual([
			"unresolved:doc_a",
			"unresolved:doc:doc_a",
			`unresolved:${long}`,
		]);
		expect([...targets.values()]).toEqual([
			{ id: "doc_a" },
			{ title: "doc_a", state: "missing" },
			{ title: "doc:doc_a", state: "missing" },
			{ title: long.slice(0, 160), state: "clipped" },
		]);
	});

	it("tell what a link of the document leads to: missing, one of several, or deleted", () => {
		const node = (id: string, distance: number) => ({ id, title: id, type: "text", folder: "", tags: [], updatedAt: 1, distance });
		const links: DocumentLinks = {
			documentId: "doc_a",
			outgoing: [
				{ resolved: true, targetDocId: "doc_b", targetTitle: "doc_b", snippet: "" },
				{ resolved: false, targetTitle: "doc_b", snippet: "" },
				{ resolved: false, targetTitle: "DOC_B", snippet: "" },
				{ resolved: false, targetTitle: "Twin", snippet: "", ambiguous: true },
				{ resolved: false, targetDocId: "doc_gone", targetTitle: "", snippet: "" },
			],
			backlinks: [],
			tags: [],
			neighbors: { nodes: [node("doc_a", 0), node("doc_b", 1)], edges: [{ source: "doc_a", target: "doc_b", resolved: true }] },
		};
		const { nodes, edges, targets } = graphAround(links);
		expect(nodes.map(({ id, title }) => [id, title])).toEqual([
			["doc:doc_a", "doc_a"],
			["doc:doc_b", "doc_b"],
			["unresolved:doc_b", "doc_b"],
			["unresolved:twin", "Twin"],
			["doc:doc_gone", "Untitled"],
		]);
		expect(filterGraph(nodes, edges, {}).edges).toHaveLength(4);
		expect(targets.get("doc:doc_b")).toEqual({ id: "doc_b" });
		expect(targets.get("unresolved:twin")).toMatchObject({ state: "several" });
		expect(targets.get("doc:doc_gone")).toMatchObject({ state: "deleted" });
	});
});

describe("a title that the server has cut", () => {
	const outgoing = (link: Partial<DocumentLinks["outgoing"][number]> & { targetTitle: string }) => {
		const { targets } = graphAround({
			documentId: "doc_a",
			outgoing: [{ resolved: false, snippet: "", ...link }],
			backlinks: [],
			tags: [],
			neighbors: { nodes: [], edges: [] },
		});
		return [...targets.values()][0];
	};

	it("is told by its length around a document, where no more is known", () => {
		expect(outgoing({ targetTitle: "x".repeat(158) })).toMatchObject({ state: "missing" });
		expect(outgoing({ targetTitle: "x".repeat(158), ambiguous: true })).toMatchObject({ state: "several" });
		for (const length of [159, 160]) {
			expect(outgoing({ targetTitle: "x".repeat(length) })).toMatchObject({ state: "clipped" });
			expect(outgoing({ targetTitle: "x".repeat(length), ambiguous: true })).toMatchObject({ state: "clipped" });
			expect(outgoing({ targetTitle: "x".repeat(length), targetDocId: "doc_gone" })).toMatchObject({ state: "deleted" });
		}
	});

	it("is told by the whole title in the library, as it came", () => {
		const stateOf = (title: string, normTitle: string) => {
			const { targets } = graphOfLibrary({
				nodes: [],
				unresolved: [{ title, normTitle, count: 1 }],
				edges: [],
				folders: [],
				tags: [],
				backfillPending: false,
			});
			return [...targets.values()][0];
		};
		expect(stateOf("X".repeat(160), "x".repeat(160))).toMatchObject({ state: "missing" });
		expect(stateOf("X".repeat(160), "x".repeat(161))).toMatchObject({ state: "clipped" });
		expect(stateOf("x".repeat(159), `${"x".repeat(159)}😀`)).toMatchObject({ state: "clipped" });
		expect(stateOf("", "")).toMatchObject({ state: "missing" });
	});
});

describe("the runner of the layout", () => {
	const init = (ids: readonly string[]): GraphLayoutRequest => ({ op: "init", graph: 1, nodes: ids.map((id) => ({ id })), edges: [] });
	const settled = (take: ReturnType<typeof vi.fn>) => waitFor(() => expect(take.mock.lastCall?.[0].settled).toBe(true));

	it("is a worker, which ends with it", () => {
		const worker = fakeWorkers();
		const take = vi.fn();
		const runner = startLayout(take);
		runner.send(init(["a"]));
		worker().answer([1, 2], true);
		expect(take).toHaveBeenCalledTimes(1);
		runner.stop();
		expect(worker().isTerminated).toBe(true);
		worker().answer([3, 4], true);
		expect(take).toHaveBeenCalledTimes(1);
	});

	it("is the page without workers", async () => {
		expect(typeof Worker).toBe("undefined");
		const take = vi.fn();
		const runner = startLayout(take);
		runner.send(init(["a", "b"]));
		await settled(take);
		runner.stop();
	});

	it("goes on here when the worker does not load, with the nodes that are held", async () => {
		const worker = fakeWorkers();
		const said = vi.spyOn(console, "error").mockImplementation(() => {});
		const take = vi.fn();
		const runner = startLayout(take);
		runner.send(init(["a", "b", "c"]));
		runner.send({ op: "pin", graph: 1, index: 0, x: 500, y: -300 });
		runner.send({ op: "pin", graph: 1, index: 1, x: 900, y: 900 });
		runner.send({ op: "unpin", graph: 1, index: 1 });
		worker().onerror?.({ message: "404" });
		expect(worker().isTerminated).toBe(true);
		expect(said).toHaveBeenCalledTimes(1);
		// It follows a held node with one step for each frame, so the end is far.
		await waitFor(() => expect(take.mock.calls.length).toBeGreaterThan(3));
		const { positions } = take.mock.lastCall![0] as GraphLayoutFrame;
		expect([...positions.slice(0, 2)]).toEqual([500, -300]);
		expect(positions[2]).not.toBe(900);
		runner.stop();
	});
});

describe("places", () => {
	const events = () => ({ select: vi.fn(), open: vi.fn(), pinned: vi.fn() });
	const stageOf = (name: string, graph: LibraryGraph) => {
		const stage = new GraphStage(document.createElement("canvas"), name, events());
		const show = (next: LibraryGraph) => {
			stage.setGraph(next);
			stage.show({ view: filterGraph(next.nodes, next.edges, {}), scope: "all", selected: null });
		};
		show(graph);
		return { stage, show };
	};

	it("are kept when they have settled, so that the graph is there at once the next time", async () => {
		const worker = fakeWorkers();
		const name = newName();
		const graph = libraryGraph(["A", "B"]);
		const first = stageOf(name, graph);
		await frames();
		// Nothing is known yet.
		expect(pictures).toBe(0);
		worker().answer([0, 0, 100, 0], true);
		first.stage.dispose();
		expect(worker().isTerminated).toBe(true);

		stageOf(name, graph).stage.measure();
		await frames();
		expect([...drawn.labels.keys()].sort()).toEqual(["A", "B"]);
		expect(FakeWorker.made).toHaveLength(2);
		expect(drawn.labels.get("B")!.x - drawn.labels.get("A")!.x).toBe(100);
	});

	it("are not kept on the way to the first rest: from a tangle the layout would hardly move again", () => {
		const worker = fakeWorkers();
		const name = newName();
		const { stage, show } = stageOf(name, libraryGraph(["A", "B"]));
		worker().answer([0, 0, 1, 0], false);
		// More came before it was at rest: it begins anew.
		show(libraryGraph(["A", "B", "C"]));
		expect(worker().sent.at(-1)).toMatchObject({ op: "init", positions: new Map() });
		worker().answer([0, 0, 1, 0, 2, 0], false);
		stage.dispose();
		expect(keptGraph(name).places.size).toBe(0);
	});

	it("stay when the same graph comes again in another order or with other titles", async () => {
		const worker = fakeWorkers();
		const { show } = stageOf(newName(), libraryGraph(["A", "B", "C"], [["A", "B"]]));
		worker().answer([0, 0, 100, 0, 200, 0], true);
		const again = libraryGraph(["C", "A", "B"], [["A", "B"]]);
		show({ ...again, nodes: again.nodes.map((node) => (node.title === "C" ? { ...node, title: "New name" } : node)) });
		await frames();
		expect(worker().sent.filter(({ op }) => op === "init")).toHaveLength(1);
		const x = (title: string) => drawn.labels.get(title)!.x;
		expect([x("B") - x("A"), x("New name") - x("A")]).toEqual([100, 200]);
	});

	it("go along to a graph that did change", () => {
		const worker = fakeWorkers();
		const { show } = stageOf(newName(), libraryGraph(["A", "B"]));
		worker().answer([0, 0, 100, 0], true);
		show(libraryGraph(["New", "B", "A"], [["New", "A"]]));
		expect(worker().sent.at(-1)).toMatchObject({
			op: "init",
			positions: new Map([
				["doc:A", { x: 0, y: 0 }],
				["doc:B", { x: 100, y: 0 }],
			]),
		});
		// An answer for the graph before belongs to other nodes.
		expect(() => worker().answer([9, 9, 9, 9], true, 1)).not.toThrow();
	});
});

describe("the canvas", () => {
	const graph = libraryGraph(["A", "B", "C"], [["A", "B"]], ["Ghost"]);
	const PLACES: Record<string, [number, number]> = {
		"doc:A": [-100, -100],
		"doc:B": [100, -100],
		"doc:C": [-100, 100],
		"unresolved:Ghost": [100, 100],
	};
	const show = async (props?: Parameters<typeof showGraph>[2]) => {
		const shown = showGraph(graph, PLACES, props);
		await frames();
		return shown;
	};

	it("selects with a click, opens with a second, and lets go on empty ground", async () => {
		const { onOpen } = await show();
		await press(nodeAt("B"));
		expect(q("[data-graph-selected='doc:B']")?.textContent).toContain("1 link");
		await click("[data-graph-open]");
		expect(onOpen).toHaveBeenLastCalledWith("doc:B", expect.any(DOMRect));
		await act(async () => void fireEvent.dblClick(canvas(), nodeAt("Ghost")));
		const [key, at] = onOpen.mock.lastCall!;
		expect(key).toBe("unresolved:Ghost");
		expect(at.x + at.width / 2).toBeCloseTo(nodeAt("Ghost").clientX);
		await press({ clientX: WIDTH / 2, clientY: HEIGHT / 2 });
		expect(q("[data-graph-selected]")).toBeNull();
		await act(async () => void fireEvent.dblClick(canvas(), { clientX: WIDTH / 2, clientY: HEIGHT / 2 }));
		expect(onOpen).toHaveBeenCalledTimes(2);
	});

	it("hits a node where it is seen from far away, where it is drawn larger than it is", async () => {
		const far = libraryGraph(["Left", "Right"]);
		showGraph(far, { "doc:Left": [-4000, 0], "doc:Right": [4000, 0] });
		await frames();
		// The smallest zoom is 0.088 here: 0.35 px, drawn with 1.5, and 4 px beside it still count.
		const { clientX } = nodeAt("Left");
		await press({ clientX, clientY: HEIGHT / 2 + 5 });
		expect(q("[data-graph-selected='doc:Left']")).not.toBeNull();
		await press({ clientX, clientY: HEIGHT / 2 + 6.5 });
		expect(q("[data-graph-selected]")).toBeNull();
	});

	it("zooms at the cursor and with the buttons, pans, and shows all again", async () => {
		await show();
		const before = nodeAt("B");
		const distance = () => drawn.labels.get("B")!.x - drawn.labels.get("A")!.x;
		expect(distance()).toBe(200);
		await act(async () => void fireEvent.wheel(canvas(), { deltaY: -200, ...before }));
		await frames();
		expect(distance()).toBeCloseTo(200 * Math.exp(0.4));
		expect(nodeAt("B").clientX).toBeCloseTo(before.clientX);
		await click(button("Show all"));
		await frames();
		expect(distance()).toBe(200);
		await click(button("Zoom in"));
		await frames();
		expect(distance()).toBeCloseTo(270);
		await click(button("Zoom out"));
		await frames();
		expect(distance()).toBeCloseTo(200);
		const { clientX, clientY } = nodeAt("A");
		await drag({ clientX: WIDTH / 2, clientY: HEIGHT / 2 }, 60, -40);
		expect(nodeAt("A")).toEqual({ clientX: clientX + 60, clientY: clientY - 40 });
		expect(q("[data-graph-selected]")).toBeNull();
	});

	it("holds a node where it is dragged to until it is let go, also after the graph was closed", async () => {
		const { worker, name, view } = await show();
		await press(nodeAt("C"));
		const from = nodeAt("C");
		await drag(from, 80, 40);
		expect(drawn.labels.get("C")!.x).toBe(from.clientX + 80);
		expect(worker().sent.at(-1)).toMatchObject({ op: "pin", index: 2, x: -20 });
		// An answer on its way from before the drag does not pull it back.
		act(() => worker().answer([-100, -100, 100, -100, -100, 100, 100, 100], false));
		await frames();
		expect(drawn.labels.get("C")!.x).toBe(from.clientX + 80);
		expect(q("[data-graph-unpin]")).not.toBeNull();

		view.unmount();
		expect(worker().isTerminated).toBe(true);
		expect([...keptGraph(name).pins.keys()]).toEqual(["doc:C"]);
		renderWithApi(
			<GraphCanvas
				name={name}
				label="Graph"
				graph={graph}
				shown={filterGraph(graph.nodes, graph.edges, {})}
				scope="all"
				onOpen={() => {}}
			/>,
			(async () => new Response("{}")) as typeof fetch,
		);
		await frames();
		expect(worker().sent.map(({ op }) => op)).toEqual(["init", "pin"]);
		await press(nodeAt("C"));
		await click("[data-graph-unpin]");
		expect(worker().sent.at(-1)).toMatchObject({ op: "unpin", index: 2 });
		expect(q("[data-graph-unpin]")).toBeNull();
	});

	it("offers to let go of a node whose drag the system ended", async () => {
		await show();
		await press(nodeAt("C"));
		await drag(nodeAt("C"), 50, 0, "pointerCancel");
		expect(q("[data-graph-unpin]")).not.toBeNull();
	});

	it("keeps pins, selection, and the place one looks at when the data comes again", async () => {
		const { change, worker } = await show();
		await press(nodeAt("C"));
		await drag(nodeAt("C"), 50, 0);
		const before = new Map(drawn.labels);
		const again = libraryGraph(["C", "B", "A"], [["A", "B"]], ["Ghost"]);
		await change({ graph: again });
		await frames();
		expect(drawn.labels).toEqual(before);
		// One more document is a new layout, which still holds the node.
		await change({ graph: libraryGraph(["D", "C", "B", "A"], [["A", "B"]], ["Ghost"]) });
		const [init, pin] = worker().sent.slice(-2);
		expect([init?.op, pin]).toEqual(["init", expect.objectContaining({ op: "pin", index: 1 })]);
		act(() => worker().answer([0, 0, 0, 0, 100, -100, -100, -100, 100, 100], false));
		await frames();
		expect(drawn.labels.get("C")).toEqual(before.get("C"));
		expect(drawn.labels.get("A")).toEqual(before.get("A"));
		expect(q("[data-graph-selected='doc:C'] [data-graph-unpin]")).not.toBeNull();
	});

	it("brings what a filter leaves into view, without moving it, and lets go of what it hides", async () => {
		const { change } = await show();
		await press(nodeAt("A"));
		const onlyB = filterGraph(
			graph.nodes.filter(({ title }) => title === "B"),
			graph.edges,
			{},
		);
		await change({ shown: onlyB, scope: "B" });
		await frames();
		expect(q("[data-graph-selected]")).toBeNull();
		expect([...drawn.labels]).toEqual([["B", expect.objectContaining({ x: WIDTH / 2 })]]);
		await change({ shown: filterGraph(graph.nodes, graph.edges, {}), scope: "all" });
		await frames();
		expect(drawn.labels.get("B")!.x - drawn.labels.get("A")!.x).toBe(200);
	});

	it("takes its colours from the page: blue for the focus, dashes for what is not created, and no amber", async () => {
		const root = document.documentElement;
		const TOKENS = {
			page: "#010101",
			"soft-hover": "#020202",
			faint: "#030303",
			soft: "#040404",
			"line-strong": "#050505",
			line: "#060606",
		};
		for (const [token, color] of Object.entries({
			...TOKENS,
			"blue-glyph": "#0000ff",
			ink: "#070707",
			subtle: "#080808",
			yellow: "#ffaa00",
		}))
			root.style.setProperty(`--color-${token}`, color);
		try {
			await show();
			expect(drawn.fills[0]).toBe("#010101");
			expect(drawn.strokes).not.toContainEqual(expect.objectContaining({ color: "#0000ff" }));
			expect(drawn.strokes.filter(({ isDashed }) => isDashed)).toHaveLength(1);
			await press(nodeAt("A"));
			expect(drawn.strokes).toContainEqual({ color: "#0000ff", isDashed: false });
			expect([...drawn.fills, ...drawn.strokes.map(({ color }) => color)]).not.toContain("#ffaa00");
			// The other theme has other values under the same names.
			root.style.setProperty("--color-page", "#111111");
			await act(async () => {
				root.dataset.theme = "dark";
			});
			await frames();
			expect(drawn.fills[0]).toBe("#111111");
		} finally {
			root.removeAttribute("style");
		}
	});
});

describe("the list beside the graph", () => {
	const TITLES = Array.from({ length: 3000 }, (_, i) => `Note ${String(i).padStart(4, "0")}`);
	const many = async ({ isOpen = true } = {}) => {
		const shown = showGraph(libraryGraph(TITLES), {});
		await frames();
		if (isOpen) await click("[data-graph-list-toggle]");
		return shown;
	};
	const key = async (name: string) => {
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: name }));
		await frames(1);
	};
	/** The option that a screen reader is told of. It must be there. */
	const active = () => {
		const id = q("[role=listbox]")!.getAttribute("aria-activedescendant");
		const option = id ? document.getElementById(id) : null;
		if (id && !option) throw new Error("The active option is not rendered");
		return option;
	};

	it("leads to each of thousands of nodes with the keyboard and has only a few of them at a time", async () => {
		const said = vi.spyOn(console, "error");
		const { onOpen } = await many();
		const list = q("[role=listbox]")!;
		await act(async () => list.focus());
		expect(active()?.textContent).toContain("Note 0000");
		await key("End");
		expect(active()?.getAttribute("aria-label")).toBe("Note 2999, 0 links");
		expect([active()?.getAttribute("aria-posinset"), active()?.getAttribute("aria-setsize")]).toEqual(["3000", "3000"]);
		expect(active()?.getAttribute("aria-selected")).toBe("true");
		// The last row ends above the lower edge, with the room around the list.
		expect(list.scrollTop).toBe(3000 * 28 + 16 - LIST_HEIGHT);
		await key("PageUp");
		await key("ArrowUp");
		expect(active()?.textContent).toContain("Note 2988");
		await key("Enter");
		expect(onOpen).toHaveBeenLastCalledWith("doc:Note 2988", expect.any(DOMRect));
		// Scrolled away from, it still has its name.
		await act(async () => list.scrollTo({ top: 0 }));
		await frames();
		expect(all("[role=option]")[0]?.textContent).toContain("Note 0000");
		expect(active()?.textContent).toContain("Note 2988");
		expect(all("[role=option]").length).toBeLessThan(40);
		await key("ArrowDown");
		expect(active()?.textContent).toContain("Note 2989");
		await key("Home");
		await key("ArrowUp");
		expect(active()?.textContent).toContain("Note 0000");
		expect(said.mock.calls.filter(([words]) => String(words).includes("flushSync"))).toEqual([]);
	});

	it("keeps the keyboard in the list after a row was pressed", async () => {
		await many();
		const row = all("[role=option]")[3]!;
		await act(async () => {
			fireEvent.pointerDown(row);
			row.focus();
			fireEvent.pointerUp(row);
			fireEvent.click(row);
		});
		expect(document.activeElement).toBe(q("[role=listbox]"));
		expect(active()?.textContent).toContain("Note 0003");
		await key("End");
		expect(document.activeElement).toBe(q("[role=listbox]"));
		await act(async () => void fireEvent.doubleClick(active()!));
	});

	it("opens with the first words of a search, and begins again when they leave out the chosen one", async () => {
		const { change } = await many({ isOpen: false });
		expect(q("[role=listbox]")).toBeNull();
		await click("[data-graph-list-toggle]");
		await act(async () => q("[role=listbox]")!.focus());
		await change({ search: " NOTE 12 " });
		expect(active()).toBeNull();
		expect(all("[role=option]")[0]?.getAttribute("aria-setsize")).toBe("100");
		await key("ArrowDown");
		expect(active()?.textContent).toContain("Note 1200");
		await change({ search: "nothing like it" });
		expect([all("[role=option]").length, active(), q("[data-graph-list]")?.textContent]).toEqual([0, null, "Nothing has this title"]);
		await key("ArrowDown");
		await key("Enter");
	});
});

/** With the letters that come before those of all titles here. */
const PLAN = `doc_${"Aa0".repeat(7)}A`;
const SEED = [
	{
		id: "doc_home",
		title: "Home",
		folder: "Work/Notes",
		source: `To [Plan](doc:cloud:${PLAN}), [[Ghost]], [[Twin]] and [[${PLAN}]]. #now\n`,
	},
	{ id: PLAN, title: "Plan", folder: "Work", source: "Words. #later\n" },
	{ id: "doc_lone", title: "Lone", folder: "", source: "Alone.\n" },
	{ id: "doc_twin1", title: "Twin", folder: "Work", source: "One.\n" },
	{ id: "doc_twin2", title: "Twin", folder: "Old", source: "Two.\n" },
];

describe("the graph of the library", () => {
	async function open(wrap: (client: DocumentsClient) => DocumentsClient = (client) => client) {
		const memory = createMemoryDocuments({
			modules: [textModule],
			seed: SEED.map(({ folder: _, ...seed }) => ({ ...seed, type: "text" })),
		});
		const library = withLibrary(memory);
		for (const { id, folder } of SEED) library.file(id, folder);
		const client = wrap(library.client);
		const shown: (string | undefined)[] = [];
		let go!: (id: string | undefined) => void;
		function Harness() {
			const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
			const [id, setId] = useState<string>();
			go = (next) => {
				shown.push(next);
				setId(next);
			};
			return (
				<WorkspaceShellProvider store={store}>
					<DocumentsWorkspace
						client={client}
						loaders={{ text: async () => ({ default: textMode }) }}
						darwinDesktop={false}
						column={COLUMN}
						activityRail={<SidebarContent />}
						{...(id ? { documentId: id } : {})}
						onOpenDocument={go}
						keysRef={{ current: {} }}
						agents={{ targets: [], missingAccess: () => undefined, activeId: undefined, select() {}, track() {}, ask() {} }}
					/>
				</WorkspaceShellProvider>
			);
		}
		const { unmount } = renderWithApi(<Harness />, (async () => new Response("{}")) as typeof fetch);
		await el("[data-documents-view]");
		await click(button("Graph"));
		return { memory, library, client, shown, unmount, go: (id: string | undefined) => act(async () => go(id)) };
	}
	const list = async () => {
		await click("[data-graph-list-toggle]");
		await el("[role=listbox]");
	};
	const titles = () => all("[data-graph-node]").map((row) => row.querySelector("span")?.textContent);

	it("has every document and every title without one, each once", async () => {
		await open();
		await list();
		expect(titles()).toEqual([PLAN, "Ghost", "Home", "Lone", "Plan", "Twin", "Twin", "Twin"]);
		expect(canvas().getAttribute("aria-label")).toContain("8 nodes, 4 links");
	});

	it("shows a folder with those below it, what is in none, a tag, and no more than is asked for", async () => {
		await open();
		await list();
		await click("[data-folder-filter='Work']");
		expect(titles()).toEqual(["Home", "Plan", "Twin"]);
		// What is not created is in no folder.
		expect(q("[data-graph-filter='unresolved']")).toBeNull();
		await click("[data-folder-filter='unfiled']");
		expect(titles()).toEqual(["Lone"]);
		await click("[data-folder-filter='all']");
		await click("[data-graph-filter='unresolved']");
		expect(titles()).toEqual(["Home", "Lone", "Plan", "Twin", "Twin"]);
		await click("[data-graph-filter='orphans']");
		expect(titles()).toEqual(["Home", "Plan"]);
		await click("[data-tag-menu]");
		await click("[data-tag-filter='later']");
		expect(q("[data-filter-chip='tag']")?.textContent).toContain("later");
		expect(document.body.textContent).toContain("Nothing fits these filters");
		await click(button("Show all documents"));
		await list();
		expect(titles()).toHaveLength(8);
	});

	it("finds a title, and leads on with the keys to open it", async () => {
		const { shown } = await open();
		const search = await el("[data-graph-search]");
		await act(async () => search.focus());
		fireEvent.change(search, { target: { value: "pla" } });
		expect(q("[data-graph-list-toggle]")).toBeNull();
		expect(titles()).toEqual(["Plan"]);
		const key = (name: string) => act(async () => void fireEvent.keyDown(document.activeElement!, { key: name }));
		await key("ArrowDown");
		expect(q("[data-graph-selected]")?.textContent).toContain("Plan");
		await key("Enter");
		expect(shown).toEqual([PLAN]);
	});

	it("creates a title without a document where one is looking, and asks which of several is meant", async () => {
		const { shown, client, library } = await open();
		await list();
		const pick = (state: string, title: string) =>
			click(all("[data-graph-node]").find((row) => row.dataset.graphNode!.startsWith(state) && row.textContent!.includes(title))!);
		await pick("unresolved:", "Twin");
		expect(q("[data-graph-selected]")?.textContent).toContain("Several documents");
		await click("[data-graph-open]");
		await el("[data-link-chooser]");
		expect(all("[data-link-choice]")).toHaveLength(2);
		expect(shown).toEqual([]);
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
		await pick("unresolved:", PLAN);
		expect(q("[data-graph-selected]")?.textContent).toContain("Not created");
		await click("[data-graph-open]");
		// Not the document whose id it reads like.
		await waitFor(() => expect(shown).toHaveLength(1));
		expect(shown[0]).not.toBe(PLAN);
		expect((await client.get(shown[0]!)).title).toBe(PLAN);
		expect(library.folderOf(shown[0]!)).toBe("");
	});

	describe("with long titles", () => {
		const REASON = "Title too long, open it from the text";
		const PREFIX = "x".repeat(160);
		/** A link to `title`, and a document that is called like its first 160 characters. */
		async function openLong(title: string) {
			const resolveTitle = vi.fn<DocumentsClient["resolveTitle"]>();
			const create = vi.fn<DocumentsClient["create"]>();
			const opened = await open((real) => ({
				...real,
				resolveTitle: resolveTitle.mockImplementation(real.resolveTitle),
				create: create.mockImplementation(real.create),
			}));
			await act(async () => {
				opened.memory.add({ id: "doc_prefix", type: "text", title: PREFIX });
				opened.memory.add({ id: "doc_linking", type: "text", title: "Linking", source: `To [[${title}]].\n` });
			});
			// The graph is asked for again when one comes back to it.
			await opened.go(PLAN);
			await opened.go(undefined);
			opened.shown.length = 0;
			await list();
			const key = `unresolved:${title}`;
			const row = await el(`[data-graph-node='${key}']`);
			return { ...opened, resolveTitle, create, key, row };
		}

		it("says why a cut one cannot be followed, and does nothing in each way to follow it", async () => {
			const { resolveTitle, create, shown, key, row } = await openLong("x".repeat(190));
			const nothingHappened = () => expect([resolveTitle.mock.calls, create.mock.calls, shown]).toEqual([[], [], []]);
			expect(row.getAttribute("aria-label")).toBe(`${PREFIX}, ${REASON}, 1 link`);
			await click(row);
			expect(q(`[data-graph-selected='${key}']`)?.textContent).toContain(`${REASON} · 1 link`);
			expect(q("[data-graph-open]")).toBeNull();
			await act(async () => void fireEvent.doubleClick(row));
			nothingHappened();
			await act(async () => void fireEvent.keyDown(q("[role=listbox]")!, { key: "Enter" }));
			nothingHappened();
			// At rest, the node that is chosen stays in the middle of the canvas.
			await waitFor(() => expect(keptGraph("library").places.has(key)).toBe(true));
			await click(row);
			await frames();
			const middle = { clientX: WIDTH / 2, clientY: HEIGHT / 2 };
			await press(middle);
			expect(q(`[data-graph-selected='${key}']`)).not.toBeNull();
			await act(async () => void fireEvent.dblClick(canvas(), middle));
			nothingHappened();
			expect(q("[data-link-chooser]")).toBeNull();
		});

		it("follows a whole one of as many characters as the server shows", async () => {
			const title = "y".repeat(160);
			const { resolveTitle, shown, client, row } = await openLong(title);
			expect(row.getAttribute("aria-label")).toBe(`${title}, not created, 1 link`);
			await click(row);
			await click("[data-graph-open]");
			await waitFor(() => expect(shown).toHaveLength(1));
			expect(resolveTitle.mock.calls).toEqual([[title]]);
			expect((await client.get(shown[0]!)).title).toBe(title);
		});
	});

	it("says quietly when something is missing, and nothing otherwise", async () => {
		let extra: Partial<DocumentGraph> | Error = {};
		const { go } = await open((real) => ({
			...real,
			graph: async () => {
				if (extra instanceof Error) throw extra;
				return { ...(await real.graph()), ...extra };
			},
		}));
		await el("[data-graph]");
		expect(q("[data-graph-note]")).toBeNull();
		const again = async (next: typeof extra) => {
			extra = next;
			await go(PLAN);
			await go(undefined);
			return waitFor(() => {
				const note = q("[data-graph-note]")?.textContent;
				if (!note) throw new Error("no note");
				return note;
			});
		};
		expect(await again({ backfillPending: true, truncated: true })).toBe(
			"Still reading the links of older documents · The oldest documents or links are left out",
		);
		await go(PLAN);
		extra = {};
		await go(undefined);
		await waitFor(() => expect(q("[data-graph-note]")).toBeNull());
		expect(await again(new Error("Away"))).toBe("May be out of date");
		expect(q("[data-graph]")).not.toBeNull();
	});

	it("says what failed and tries again", async () => {
		let isAway = true;
		await open((real) => ({
			...real,
			graph: async () => {
				if (isAway) throw new DocumentError("unavailable", "The server is away");
				return real.graph();
			},
		}));
		await waitFor(() => expect(q("[role=alert]")?.textContent).toContain("The server is away"));
		isAway = false;
		await click(button("Try again"));
		await el("[data-graph]");
	});

	it("comes back as it was left, without a new layout", async () => {
		const { go, memory } = await open();
		await el("[data-graph]");
		await waitFor(() => expect(keptGraph("library").places.size).toBeGreaterThanOrEqual(8));
		await frames(3);
		const before = new Map(drawn.labels);
		await go(PLAN);
		expect(q("[data-graph]")).toBeNull();
		pictures = 0;
		await go(undefined);
		await frames(1);
		expect(pictures).toBeGreaterThan(0);
		const [a, b] = [before.get("Home")!, drawn.labels.get("Home")!];
		expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(5);
		expect(sourceOf(memory.authority(PLAN).doc).toString()).toBe("Words. #later\n");
	});
});
