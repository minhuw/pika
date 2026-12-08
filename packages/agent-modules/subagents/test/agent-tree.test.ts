import { describe, expect, it } from "vitest";
import type { AgentRecord } from "../src/types.js";
import { agentTree } from "../src/ui/agent-tree.js";

const rec = (id: string, startedAt: number, parentAgentId?: string) => ({ id, startedAt, parentAgentId }) as AgentRecord;
const layout = (records: AgentRecord[]) => agentTree(records).map((r) => `${r.prefix}${r.record.id}`);

describe("agentTree", () => {
	it.each([
		[
			"keeps top-level order and sorts children earliest-first",
			[rec("b", 20), rec("b-late", 40, "b"), rec("a", 10), rec("b-early", 30, "b")],
			["b", "├ b-early", "└ b-late", "a"],
		],
		[
			"continues rail under ├ and blank under └ for grandchildren",
			[rec("p", 0), rec("c1", 1, "p"), rec("g1", 2, "c1"), rec("c2", 3, "p"), rec("g2", 4, "c2")],
			["p", "├ c1", "│ └ g1", "└ c2", "  └ g2"],
		],
		["drops orphans whose parent is missing", [rec("p", 0), rec("orphan", 1, "gone")], ["p"]],
	])("%s", (_label, input, expected) => {
		expect(layout(input)).toEqual(expected);
	});
});
