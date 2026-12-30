import { describe, expect, it } from "vitest";
import {
	clampRatio,
	closeLeaf,
	depth,
	focusNext,
	focusPrevious,
	focusSuccessorOnClose,
	leaf as L,
	leaves,
	MAX_DEPTH,
	MAX_LEAVES,
	moveLeaf,
	type PaneTree,
	PaneTreeError,
	parse,
	replaceLeaf,
	sameTree,
	setRatio,
	splitLeaf,
} from "../src/nodes/panes/pane-tree";

const S = (direction: "row" | "column", first: PaneTree, second: PaneTree, ratio = 0.5): PaneTree => ({
	type: "split",
	direction,
	ratio,
	first,
	second,
});
const R = (a: PaneTree, b: PaneTree, r?: number) => S("row", a, b, r);
const C = (a: PaneTree, b: PaneTree, r?: number) => S("column", a, b, r);
const abc = R(L("a"), C(L("b"), L("c")));
const v1 = (tree: unknown) => ({ version: 1, tree });

describe("splitting, closing & replacing", () => {
	it("puts the new pane after (right or below) or before (left or above) the leaf, halving it", () => {
		expect([splitLeaf(L("a"), "a", "row", "b", "after"), splitLeaf(L("a"), "a", "column", "b", "before")]).toEqual([
			R(L("a"), L("b")),
			C(L("b"), L("a")),
		]);
		const tree = splitLeaf(abc, "c", "row", "d", "after");
		expect([leaves(tree), tree]).toEqual([["a", "b", "c", "d"], R(L("a"), C(L("b"), R(L("c"), L("d"))))]);
		expect(setRatio(abc, [], 0.3)).toMatchObject({ ratio: 0.3 });
		expect(splitLeaf(setRatio(abc, [], 0.3), "a", "column", "d", "after")).toMatchObject({ ratio: 0.3 });
	});
	it("refuses an unknown leaf, a terminal that already has a pane, and growing past the limits", () => {
		expect(() => splitLeaf(abc, "x", "row", "d", "after")).toThrow(PaneTreeError);
		expect(() => splitLeaf(abc, "a", "row", "b", "after")).toThrow(/already has a pane/);
		let deep: PaneTree = L("t0");
		for (let i = 1; i <= MAX_DEPTH; i++) deep = splitLeaf(deep, `t${i - 1}`, "row", `t${i}`, "after");
		expect(depth(deep)).toBe(MAX_DEPTH);
		expect(() => splitLeaf(deep, `t${MAX_DEPTH}`, "row", "deeper", "after")).toThrow(/deep/);
		let wide: PaneTree = L("w0");
		const q = ["w0"];
		for (let i = 1; i < MAX_LEAVES; i++) {
			const at = q.shift()!;
			wide = splitLeaf(wide, at, i % 2 ? "row" : "column", `w${i}`, "after");
			q.push(at, `w${i}`);
		}
		expect(leaves(wide)).toHaveLength(MAX_LEAVES);
		expect(() => splitLeaf(wide, "w0", "row", "one-more", "after")).toThrow(/at most 64/);
	});
	it("gives the parent's place, and its share, to the sibling", () => {
		const tree = R(L("a"), C(L("b"), L("c"), 0.25), 0.7);
		expect([closeLeaf(tree, "b"), closeLeaf(tree, "a"), closeLeaf(L("a"), "a")]).toEqual([
			R(L("a"), L("c"), 0.7),
			C(L("b"), L("c"), 0.25),
			null,
		]);
	});
	it("leaves the tree as it is (the same object) for a terminal without a pane", () => {
		expect(closeLeaf(abc, "x")).toBe(abc);
		expect(closeLeaf(L("a"), "x")).toEqual(L("a"));
	});
	it("swaps the terminal in place and refuses unknown or duplicate ids", () => {
		expect(replaceLeaf(abc, "b", "z")).toEqual(R(L("a"), C(L("z"), L("c"))));
		expect(() => replaceLeaf(abc, "x", "z")).toThrow(PaneTreeError);
		expect(() => replaceLeaf(abc, "b", "c")).toThrow(/already has a pane/);
	});
});

describe("focus", () => {
	it("moves in reading order and wraps", () => {
		expect([focusNext(abc, "a"), focusNext(abc, "c"), focusPrevious(abc, "a"), focusPrevious(abc, "b"), focusNext(L("a"), "a")]).toEqual([
			"b",
			"a",
			"c",
			"a",
			"a",
		]);
	});
	it("starts at the first (next) or last (previous) pane from none", () => {
		expect([focusNext(abc, undefined), focusNext(abc, "gone"), focusPrevious(abc, "gone")]).toEqual(["a", "a", "c"]);
	});
	it.each([
		[
			"goes to the sibling leaf",
			[
				[R(L("a"), L("b")), "a", "b"],
				[R(L("a"), L("b")), "b", "a"],
			],
		],
		[
			"goes to the pane touching the freed edge on the same axis",
			[
				[R(L("a"), R(L("b"), L("c"))), "a", "b"],
				[R(R(L("a"), L("b")), L("c")), "c", "b"],
				[C(C(L("a"), L("b")), L("c")), "c", "b"],
			],
		],
		[
			"goes to the first in reading order across a split on the other axis",
			[
				[abc, "a", "b"],
				[R(C(L("b"), L("c")), L("a")), "a", "b"],
				[R(L("a"), C(R(L("b"), L("c")), L("d"))), "a", "b"],
				[R(R(C(L("b"), L("c")), L("d")), L("a")), "a", "d"],
			],
		],
		[
			"falls back to the first pane, or none when the last one closes",
			[
				[abc, "gone", "a"],
				[L("a"), "a", undefined],
			],
		],
	] as const)("after close: %s", (_, cases) => {
		for (const [tree, closed, want] of cases) expect(focusSuccessorOnClose(tree, closed)).toBe(want);
	});
});

describe("ratios & moving", () => {
	it("keep each side at least 50 px of a measured size", () => {
		for (const [r, px, want] of [
			[0.01, 1000, 0.05],
			[0.99, 1000, 0.95],
			[0.3, 1000, 0.3],
			[0.1, 80, 0.5],
			[0.9, 80, 0.5],
		] as const)
			expect(clampRatio(r, px)).toBe(want);
	});
	it("stay within 0.1–0.9 without a size", () => {
		for (const [r, want] of [
			[0.01, 0.1],
			[0.99, 0.9],
			[0.4, 0.4],
		] as const)
			expect(clampRatio(r)).toBe(want);
		expect(() => clampRatio(Number.NaN)).toThrow(PaneTreeError);
	});
	it("are set on the split at the path, and a path that misses a split throws", () => {
		expect([setRatio(abc, ["second"], 0.02, 1000), setRatio(abc, [], 0.75)]).toEqual([
			R(L("a"), C(L("b"), L("c"), 0.05), 0.5),
			expect.objectContaining({ ratio: 0.75 }),
		]);
		expect(() => setRatio(abc, ["first"], 0.5)).toThrow(/No split/);
		expect(() => setRatio(L("a"), [], 0.5)).toThrow(/No split/);
	});
	it("puts the source on the target's edge and closes its old place", () => {
		expect([moveLeaf(abc, "a", "c", "right"), moveLeaf(abc, "c", "a", "top")]).toEqual([
			C(L("b"), R(L("c"), L("a"))),
			R(C(L("c"), L("a")), L("b")),
		]);
		expect(() => moveLeaf(abc, "a", "a", "left")).toThrow(PaneTreeError);
		expect(() => moveLeaf(abc, "x", "a", "left")).toThrow(PaneTreeError);
	});
	it("can be a no-op, which sameTree tells", () => {
		const pair = R(L("a"), L("b"));
		expect([sameTree(moveLeaf(pair, "a", "b", "left"), pair), sameTree(moveLeaf(pair, "a", "b", "right"), pair)]).toEqual([true, false]);
	});
});

describe("storage", () => {
	it("parses stored layouts from JSON or an object", () => {
		const tree = setRatio(abc, ["second"], 0.3);
		expect([parse(JSON.stringify(v1(tree))), parse(v1(tree))]).toEqual([tree, tree]);
	});
	it.each<[string, unknown]>([
		["not JSON", "{"],
		["not an object", "[]"],
		["no version", { tree: L("a") }],
		["another version", { version: 2, tree: L("a") }],
		["an extra key", { version: 1, tree: L("a"), focused: "a" }],
		["an unknown node type", v1({ type: "tab", terminalId: "a" })],
		["a leaf without an id", v1({ type: "leaf" })],
		["an empty id", v1({ type: "leaf", terminalId: "" })],
		["a leaf with extra keys", v1({ type: "leaf", terminalId: "a", ratio: 1 })],
		["Orca's direction names", v1({ type: "split", direction: "vertical", ratio: 0.5, first: L("a"), second: L("b") })],
		["a missing ratio", v1({ type: "split", direction: "row", first: L("a"), second: L("b") })],
		["a ratio of 0", v1(R(L("a"), L("b"), 0))],
		["a ratio of 1", v1(R(L("a"), L("b"), 1))],
		["a missing child", v1({ type: "split", direction: "row", ratio: 0.5, first: L("a") })],
		["a terminal twice", v1(R(L("a"), L("a")))],
	])("refuses %s", (_, input) => {
		expect(() => parse(typeof input === "string" ? input : JSON.stringify(input))).toThrow(PaneTreeError);
	});
	it("refuses more than 16 splits deep and more than 64 panes", () => {
		let deep: PaneTree = L("t0");
		for (let i = 1; i <= MAX_DEPTH + 1; i++) deep = R(deep, L(`t${i}`));
		expect(depth(deep)).toBe(MAX_DEPTH + 1);
		expect(() => parse(v1(deep))).toThrow(/deep/);
		expect(() => parse(v1((deep as Extract<PaneTree, { type: "split" }>).first))).not.toThrow();
		const bal = (from: number, n: number): PaneTree =>
			n === 1 ? L(`w${from}`) : R(bal(from, Math.floor(n / 2)), bal(from + Math.floor(n / 2), n - Math.floor(n / 2)));
		expect(() => parse(v1(bal(0, MAX_LEAVES)))).not.toThrow();
		expect(() => parse(v1(bal(0, MAX_LEAVES + 1)))).toThrow(/at most 64/);
	});
});
