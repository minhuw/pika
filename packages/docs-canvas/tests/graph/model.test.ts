import { describe, expect, it } from "vitest";
import { cleanEdges, extractLocalSubgraph, filterGraph, type GraphNodeInput, type GraphView } from "../../src/graph/index.ts";

const ids = (view: GraphView): string => view.nodes.map(({ id }) => id).join("");
const links = (view: GraphView): string[] => view.edges.map(({ source, target }) => source + target);
const edges = (...pairs: string[]) => pairs.map((pair) => ({ source: pair[0]!, target: pair[1]! }));

const nodes: GraphNodeInput[] = [
	{ id: "a", title: "Alpha plan", folder: "Research", tags: ["Graph", "idea"] },
	{ id: "b", title: "Beta", folder: "Research/Graphs", tags: ["#graph"] },
	{ id: "c", title: "Gamma plan", folder: "Research2" },
	{ id: "d", title: "图谱 Delta", folder: null, tags: ["idea"] },
	{ id: "e", title: "Future Idea", unresolved: true },
	{ id: "f", title: "Alone", folder: "/Research/" },
];
const all = edges("ab", "bc", "cd", "ae");

describe("cleanEdges", () => {
	it("leaves out loops, repeated links and links to nowhere, and keeps both directions", () => {
		expect(cleanEdges(nodes, edges("aa", "ab", "ab", "ba", "ax", "xa"))).toEqual(edges("ab", "ba"));
	});
});

describe("extractLocalSubgraph", () => {
	it("follows links both ways, as far as asked", () => {
		expect(ids(extractLocalSubgraph(nodes, all, "b", 1))).toBe("abc");
		expect(ids(extractLocalSubgraph(nodes, all, "b", 2))).toBe("abcde");
		expect(ids(extractLocalSubgraph(nodes, all, "d", 2))).toBe("bcd");
	});
	it("has every link among its nodes, with its direction", () => {
		const local = extractLocalSubgraph(nodes, edges("ba", "ca", "cb", "cd"), "a", 1);
		expect(links(local)).toEqual(["ba", "ca", "cb"]);
		expect(local.degrees.get("c")).toBe(2);
	});
	it("goes round a circle once, and is only the centre without links", () => {
		expect(ids(extractLocalSubgraph(nodes, edges("ab", "bc", "ca", "aa"), "a", 2))).toBe("abc");
		expect(ids(extractLocalSubgraph(nodes, all, "f", 2))).toBe("f");
	});
	it("is empty when the centre is not in the graph", () => {
		expect(extractLocalSubgraph(nodes, all, "x", 2)).toEqual({ nodes: [], edges: [], degrees: new Map() });
	});
});

describe("filterGraph", () => {
	it("shows everything unless told otherwise, and counts different neighbours", () => {
		const view = filterGraph(nodes, [...all, ...edges("ba", "ab", "bb")], {});
		expect(ids(view)).toBe("abcdef");
		expect(Object.fromEntries(view.degrees)).toEqual({ a: 2, b: 2, c: 2, d: 1, e: 1, f: 0 });
	});
	it.each(["Research", "Research/", "/Research"])("takes the folder %s with all below it, not one that begins alike", (folder) => {
		const view = filterGraph(nodes, all, { folder });
		expect(ids(view)).toBe("abf");
		expect(links(view)).toEqual(["ab"]);
	});
	it("takes a tag in any case, with or without its sign", () => {
		expect(ids(filterGraph(nodes, all, { tag: "graph" }))).toBe("ab");
		expect(ids(filterGraph(nodes, all, { tag: "#GRAPH" }))).toBe("ab");
		expect(ids(filterGraph(nodes, all, { tag: "gra" }))).toBe("");
	});
	it("finds titles in any case", () => {
		expect(ids(filterGraph(nodes, all, { query: " PLAN " }))).toBe("ac");
		expect(ids(filterGraph(nodes, all, { query: "图谱" }))).toBe("d");
	});
	it("takes null and empty text as no condition", () => {
		expect(ids(filterGraph(nodes, all, { folder: null, tag: null, query: "  " }))).toBe("abcdef");
	});
	it("hides unresolved nodes with their links", () => {
		const view = filterGraph(nodes, all, { showUnresolved: false });
		expect(ids(view)).toBe("abcdf");
		expect(links(view)).toEqual(["ab", "bc", "cd"]);
		expect(view.degrees.get("a")).toBe(1);
	});
	it("hides orphans, also those that only lost their neighbours to another condition", () => {
		expect(ids(filterGraph(nodes, all, { showOrphans: false }))).toBe("abcde");
		const view = filterGraph(nodes, edges("ab", "de", "ff"), { showOrphans: false, showUnresolved: false });
		expect(ids(view)).toBe("ab");
		expect([...view.degrees.keys()]).toEqual(["a", "b"]);
	});
});
