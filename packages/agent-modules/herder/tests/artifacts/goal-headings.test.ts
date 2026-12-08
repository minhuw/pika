import { describe, expect, it } from "vitest";
import { type Goal, GoalError, parseGoal } from "../../src/artifacts/goal.ts";

// Line numbers count from VALID (`## Intent` = 3, `## Budget` = 20).
const VALID = [
	"# Goal: t", "", "## Intent", "Why.", "", "## Acceptance criteria", "- AC-1: x. verify: check:unit", "",
	"## Checks", "| id | command | timeout | integrate |", "| --- | --- | --- | --- |", "| unit | npm test | 10m | yes |", "",
	"## Constraints", "- keep the output", "", "## Out of scope", "- other commands", "", "## Budget", "max_agents: 40",
];
const PARSED: Goal = {
	title: "t", intent: "Why.", criteria: [{ id: "AC-1", text: "x.", verify: { kind: "check", checks: ["unit"] } }],
	checks: [{ id: "unit", command: "npm test", timeoutMs: 600_000, integrate: true }],
	constraints: ["keep the output"], outOfScope: ["other commands"], budget: { maxAgents: 40 },
};
const rename = (from: string, to: string) => VALID.map((l) => (l === from ? to : l)).join("\n");
const insert = (after: number, ...lines: string[]) => [...VALID.slice(0, after), ...lines, ...VALID.slice(after)].join("\n");
const unknown = (n: number, h: string) => `line ${n}: unknown heading \`${h}\`; the only headings are the \`# Goal:\` title and the sections intent, acceptance criteria, criteria, checks, constraints, out of scope, budget`;
const problemsOf = (text: string): string[] => {
	try { parseGoal(text); } catch (error) { expect(error).toBeInstanceOf(GoalError); return (error as GoalError).problems; }
	throw new Error("expected parseGoal to throw");
};

describe("parseGoal headings", () => {
	it("parses the base goal and reports multiple unknown headings together with other problems", () => {
		expect(parseGoal(VALID.join("\n"))).toEqual(PARSED);
		const text = insert(15, "### Details").replace("## Intent", "## Summary").replace("max_agents: 40", "max_agents: 0\n\n## Notes\n## Budget");
		expect(problemsOf(text)).toEqual([
			unknown(3, "## Summary"), unknown(16, "### Details"), unknown(24, "## Notes"),
			"line 25: duplicate `## Budget` section (first on line 21); merge them into one",
			'line 22: budget max_agents must be a positive integer, got "0"',
		]);
	});

	it.each<[string, string, string[]]>([
		["unknown `##` section", insert(21, "", "## Notes", "- remember this"), [unknown(23, "## Notes")]],
		["unknown `#` heading", insert(5, "# Background", "Long ago.", ""), [unknown(6, "# Background")]],
		["unknown `######` heading", insert(4, "###### Fine print ######"), [unknown(5, "###### Fine print ######")]],
		["heading before title", ["## Preface", ...VALID].join("\n"), [unknown(1, "## Preface")]],
		["`## Constraint`", rename("## Constraints", "## Constraint"), [unknown(14, "## Constraint")]],
		["`## Budgets`", rename("## Budget", "## Budgets"), [unknown(20, "## Budgets")]],
		["`## Check`", rename("## Checks", "## Check"), [unknown(9, "## Check"), 'line 7: AC-1 references unknown check "unit" (declared: none)']],
		["`###` sub-heading", insert(15, "### Details", "- and the exit code"), [unknown(16, "### Details")]],
		["second `# Goal:` line", insert(21, "", "# Goal: another"), [unknown(23, "# Goal: another")]],
		["CRLF file", rename("## Budget", "## Budgets").replace(/\n/g, "\r\n"), [unknown(20, "## Budgets")]],
	])("refuses %s", (_name, text, problems) => { expect(problemsOf(text)).toEqual(problems); });

	it.each<[string, string]>([
		["## Intent", "# intent"], ["## Intent", "## INTENT"], ["## Intent", "###### Intent:"], ["## Intent", "## Intent ##"], ["## Intent", "##\tIntent"],
		["## Acceptance criteria", "## Acceptance Criteria"], ["## Acceptance criteria", "## acceptance-criteria"], ["## Acceptance criteria", "## Acceptance_Criteria:"],
		["## Acceptance criteria", "## Acceptance   criteria #"], ["## Acceptance criteria", "## Criteria"], ["## Acceptance criteria", "### CRITERIA:"],
		["## Checks", "# Checks"], ["## Checks", "## CHECKS:"], ["## Checks", "#### checks ####"],
		["## Constraints", "## constraints"], ["## Constraints", "### Constraints:"], ["## Constraints", "## Constraints #"],
		["## Out of scope", "## Out-of-scope"], ["## Out of scope", "## out_of_scope"], ["## Out of scope", "## Out Of Scope:"], ["## Out of scope", "## OUT OF SCOPE ##"],
		["## Budget", "## budget"], ["## Budget", "## BUDGET:"], ["## Budget", "###### Budget #"],
		["# Goal: t", "# goal: t"], ["# Goal: t", "# GOAL \u2014 t"], ["# Goal: t", "#  Goal - t"], ["# Goal: t", "# Goal:t"],
	])("still reads `%s` written as `%s`", (heading, variant) => { expect(parseGoal(rename(heading, variant))).toEqual(PARSED); });

	it("ignores headings inside code fences and HTML comments", () => {
		for (const fence of [["```md", "## Notes", "### Details", "# Goal: fenced", "```"], ["~~~", "## Constraint", "~~~"], ["  ````", "  ```", "## Budgets", "  ````"]]) {
			expect(parseGoal(insert(4, ...fence))).toEqual({ ...PARSED, intent: ["Why.", ...fence].join("\n") });
		}
		for (const comment of [["<!--", "## Notes", "### Details", "# Goal: commented", "-->"], ["<!-- guidance", "## Check -->"]]) {
			expect(parseGoal(insert(4, ...comment))).toEqual(PARSED);
		}
	});
});
