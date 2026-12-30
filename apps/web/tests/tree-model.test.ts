import { describe, expect, it } from "vitest";
import type { SessionTree, TreeNode } from "../src/lib/types";
import { ancestorsOf, buildFamily, continuesAt, defaultExpanded, expandAll, familyTotals, visibleRows } from "../src/tree/model";
import { iso, summary } from "./support/fixtures";

const NOW = Date.parse(iso(10_000_000)),
	at = (ms: number) => Date.parse(iso(ms));
const node = (id: string, depth: number, extra: Partial<TreeNode> = {}): TreeNode => {
	const { children: _, ...rest } = summary(id, { cost: 1, tokens: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } });
	return { ...rest, depth, ...extra };
};
const build = (nodes: TreeNode[], extra: Partial<SessionTree> = {}) => buildFamily({ rootId: nodes[0]?.id ?? "", nodes, ...extra }, NOW);
const shape = (f: ReturnType<typeof build>) => f.nodes.map((n) => [n.id, n.depth, n.parentId]);
const ids = (f: ReturnType<typeof build>, open: Set<string>) => visibleRows(f, open).map((n) => n.id);
const FAMILY = [node("r", 0), node("a", 1), node("a1", 2), node("a2", 2), node("a2x", 3), node("b", 1)];

describe("the agent tree model", () => {
	it("rebuilds parents, children, counts, and subtree totals from the pre-order depths", () => {
		const f = build(FAMILY);
		expect(shape(f)).toEqual([
			["r", 0, undefined],
			["a", 1, "r"],
			["a1", 2, "a"],
			["a2", 2, "a"],
			["a2x", 3, "a2"],
			["b", 1, "r"],
		]);
		expect(f.byId.get("r")).toMatchObject({ children: ["a", "b"], descendants: 5 });
		expect(f.byId.get("a")).toMatchObject({ descendants: 3, subtreeCost: 4, subtreeTokens: 40 });
		expect([f.byId.get("b")?.subtreeCost, f.maxDepth, familyTotals(f)]).toEqual([1, 3, { sessions: 6, levels: 4, cost: 6, tokens: 60 }]);
		expect([ancestorsOf(f, "a2x"), ancestorsOf(f, "r"), ancestorsOf(f, "missing")]).toEqual([["r", "a", "a2"], [], []]);
	});
	it("ignores parentSessionId, which the public view strips", () => {
		expect(build(FAMILY.map((n) => ({ ...n, parentSessionId: "elsewhere" }))).byId.get("a2x")?.parentId).toBe("a2");
	});
	it("clamps depth jumps, treats bad depths as roots, and keeps the first of duplicate ids", () => {
		const f = build([
			node("r", 0),
			node("deep", 5),
			node("deeper", 9),
			node("dup", 1),
			node("deep", 1),
			node("odd", Number.NaN),
			node("x", 1),
		]);
		expect(shape(f)).toEqual([
			["r", 0, undefined],
			["deep", 1, "r"],
			["deeper", 2, "deep"],
			["dup", 1, "r"],
			["odd", 0, undefined],
			["x", 1, "odd"],
		]);
		expect(build([node("c", 3), node("d", 4)]).nodes.map((n) => n.depth)).toEqual([0, 1]);
		expect(buildFamily({ rootId: "r", nodes: [] }, NOW)).toMatchObject({ nodes: [], maxDepth: 0, span: undefined });
	});
	it("falls back on whichever time a session has, and ends a live session at its last activity", () => {
		const f = build([
			node("r", 0, { startedAt: iso(0), lastAt: iso(60_000) }),
			node("noStart", 1, { startedAt: "", lastAt: iso(30_000) }),
			node("noEnd", 1, { startedAt: iso(20_000), lastAt: "", durationMs: 5000 }),
			node("none", 1, { startedAt: "", lastAt: "" }),
			node("live", 1, { startedAt: iso(1000), lastAt: new Date(NOW - 5000).toISOString() }),
		]);
		expect(f.byId.get("noStart")).toMatchObject({ start: at(30_000), end: at(30_000) });
		expect(f.byId.get("noEnd")).toMatchObject({ start: at(20_000), end: at(25_000) });
		expect(f.byId.get("none")).toMatchObject({ start: undefined, end: undefined });
		expect(f.byId.get("live")).toMatchObject({ live: true, end: NOW - 5000 });
		expect(f.span).toEqual({ start: at(0), end: NOW - 5000 });
	});
	it("says at each level whether a later sibling follows, as tree draws its lines", () => {
		const f = build(FAMILY);
		expect(Object.fromEntries(f.nodes.map((n) => [n.id, continuesAt(f, n)]))).toEqual({
			r: [],
			a: [true],
			a1: [true, true],
			a2: [true, false],
			a2x: [true, false, false],
			b: [false],
		});
	});
	it("shows only what the expansion set opens", () => {
		const f = build(FAMILY);
		for (const [open, want] of [
			[expandAll(f), ["r", "a", "a1", "a2", "a2x", "b"]],
			[new Set(["r"]), ["r", "a", "b"]],
			[new Set(["r", "a"]), ["r", "a", "a1", "a2", "b"]],
			[new Set<string>(), ["r"]],
		] as const)
			expect(ids(f, open)).toEqual(want);
	});
	it("opens everything in a small family and only the path to the current session in a large one", () => {
		expect([...defaultExpanded(build(FAMILY), "b")].sort()).toEqual(["a", "a2", "r"]);
		const many = [node("r", 0), node("a", 1), node("a1", 2), node("a1x", 3), node("a1xy", 4)];
		for (let i = 0; i < 210; i++) many.push(node(`w${i}`, 1), node(`w${i}c`, 2));
		const large = build(many),
			open = defaultExpanded(large, "a1x");
		expect([[...open].sort(), ids(large, open).slice(0, 6)]).toEqual([
			["a", "a1", "a1x", "r"],
			["r", "a", "a1", "a1x", "a1xy", "w0"],
		]);
		expect(ids(large, open)).not.toContain("w0c");
	});
});
