import { describe, expect, it } from "vitest";
import { RecentTerminals } from "../src/nodes/workspace/recent";
import { makeTerminal } from "./support/workspace";

describe("the terminal the workspace header describes", () => {
	const terminals = ["a", "b", "c"].map((id) => makeTerminal(id));
	it.each<[string, [string, string, string][], [string, string, string | undefined, typeof terminals?][], (string | undefined)[]]>([
		[
			"is the pane on screen while a terminal has focus",
			[],
			[
				["n1", "/p", "a"],
				["n1", "/p", "b"],
			],
			["a", "b"],
		],
		[
			"is the place's last focused pane while an editor or diff has focus",
			[
				["n1", "/p", "a"],
				["n1", "/p", "b"],
			],
			[
				["n1", "/p", undefined],
				["n1", "/p", undefined],
			],
			["b", "b"],
		],
		[
			"is none in a place where no pane had focus yet, whatever other places and nodes saw",
			[
				["n1", "/p", "a"],
				["n2", "/q", "c"],
			],
			[
				["n1", "/q", undefined],
				["n2", "/p", undefined],
			],
			[undefined, undefined],
		],
		[
			"is none once the node no longer lists the last focused pane",
			[["n1", "/p", "a"]],
			[["n1", "/p", undefined, [makeTerminal("b")]]],
			[undefined],
		],
	])("%s", (_name, seed, queries, want) => {
		const recent = new RecentTerminals();
		for (const [n, p, id] of seed) recent.shown(n, p, id, terminals);
		expect(
			queries.map(([n, p, id, list = terminals]) => {
				const res = recent.shown(n, p, id, list);
				return res === undefined ? undefined : res.terminalId;
			}),
		).toEqual(want);
	});
});
