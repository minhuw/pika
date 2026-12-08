import { describe, expect, it } from "vitest";
import { GoalError, goalDraft, hashGoal, parseDuration, parseGoal } from "../../src/artifacts/goal.ts";
import { DEFAULT_CHECK_TIMEOUT_MS } from "../../src/config.ts";
import { makeGoal } from "../support/helpers.ts";

const EXAMPLE = makeGoal({
	title: "Add a --json flag to the status command",
	intent: "Scripts need machine-readable status output.",
	criteria: [
		"- AC-1: WHEN the user runs `status --json` THE SYSTEM SHALL print one JSON object. verify: check:unit-tests",
		'- AC-2: The help text is clear. verify: judge — rubric: "The --help output documents --json in one sentence"',
	],
	checks: ["| unit-tests | npm test | 10m | yes |", "| typecheck | npm run typecheck | 5m | yes |"],
	constraints: ["- Must not change the default text output"],
	outOfScope: ["- Other commands"],
	budget: ["max_agents: 40", "max_fix_attempts: 3"],
});
const OK_AC = "- AC-1: x. verify: check:unit-tests";
const withCriteria = (criteria: string, checks = "| unit-tests | npm test | 10m | yes |") =>
	`# Goal: t\n\n## Acceptance criteria\n${criteria}\n\n## Checks\n| id | command | timeout | integrate |\n| --- | --- | --- | --- |\n${checks}\n`;

const problemsOf = (text: string): string[] => {
	try { parseGoal(text); } catch (error) { expect(error).toBeInstanceOf(GoalError); return (error as GoalError).problems; }
	throw new Error("expected parseGoal to throw");
};

describe("parseGoal", () => {
	it("parses the documented example, BOM, formatting variants, verify: inside text, and normalized ids", () => {
		const parsed = parseGoal(EXAMPLE);
		expect(parsed).toEqual({
			title: "Add a --json flag to the status command", intent: "Scripts need machine-readable status output.",
			criteria: [
				{ id: "AC-1", text: "WHEN the user runs `status --json` THE SYSTEM SHALL print one JSON object.", verify: { kind: "check", checks: ["unit-tests"] } },
				{ id: "AC-2", text: "The help text is clear.", verify: { kind: "judge", rubric: "The --help output documents --json in one sentence" } },
			],
			checks: [
				{ id: "unit-tests", command: "npm test", timeoutMs: 600_000, integrate: true },
				{ id: "typecheck", command: "npm run typecheck", timeoutMs: 300_000, integrate: true },
			],
			constraints: ["Must not change the default text output"], outOfScope: ["Other commands"],
			budget: { maxAgents: 40, maxFixAttempts: 3 },
		});
		expect(parseGoal(`\uFEFF${EXAMPLE}`)).toEqual(parsed);

		const goal = parseGoal([
			"# goal:   Variants  ", "", "<!-- guidance -->", "## INTENT", "", "Line one.", "Line two.", "",
			"## Acceptance Criteria", "", "* [ ] **AC-1:** first. verify: check:a, check:b", "",
			"- [x] AC-2 second - verify: judge - rubric: 'single quoted'", "- AC-3: third", "  continues here. Verify: `check:b`.",
			"1. AC-4: fourth. verify: judge — rubric: “curly”.",
			"", "## Checks", "| ID | Command | Timeout | Integrate? |", "|:--|:--|--:|:-:|",
			"| `a` | `grep -c x \\| wc -l` | 1h30m | true |", "| b | echo \\\\n ok |  | No |", "| c | true | 30s | |",
			"## Constraints", "- one", "  wrapped", "- two", "## Out-of-scope", "- nothing", "## Budget", "- max-fix-attempts: 2",
		].join("\r\n"));
		expect(goal).toEqual({
			title: "Variants", intent: "Line one.\nLine two.",
			criteria: [
				{ id: "AC-1", text: "first.", verify: { kind: "check", checks: ["a", "b"] } },
				{ id: "AC-2", text: "second", verify: { kind: "judge", rubric: "single quoted" } },
				{ id: "AC-3", text: "third continues here.", verify: { kind: "check", checks: ["b"] } },
				{ id: "AC-4", text: "fourth.", verify: { kind: "judge", rubric: "curly" } },
			],
			checks: [
				{ id: "a", command: "grep -c x | wc -l", timeoutMs: 90 * 60_000, integrate: true },
				{ id: "b", command: "echo \\\\n ok", timeoutMs: DEFAULT_CHECK_TIMEOUT_MS, integrate: false },
				{ id: "c", command: "true", timeoutMs: 30_000, integrate: false },
			],
			constraints: ["one wrapped", "two"], outOfScope: ["nothing"], budget: { maxFixAttempts: 2 },
		});

		expect(parseGoal(withCriteria("- AC-1: the CLI prints `verify: ok` when done. verify: check:unit-tests")).criteria)
			.toEqual([{ id: "AC-1", text: "the CLI prints `verify: ok` when done.", verify: { kind: "check", checks: ["unit-tests"] } }]);
		expect(parseGoal(withCriteria("- AC-007: x. verify: check:unit-tests")).criteria[0].id).toBe("AC-7");
	});

	it("ignores headings, criteria, and table rows inside code fences", () => {
		const goal = parseGoal([
			"# Goal: t", "## Intent", "Run:", "```sh", "# not a heading", "```",
			"## Acceptance criteria", "- AC-1: a. verify: check:unit-tests", "```sh", "# comment", "- AC-9: fenced. verify: check:nope", "```",
			"- AC-2: b. verify: check:unit-tests", "  ````md", "  ```", "  ## Checks", "  ~~~", "  ```` trailing", "  `````", "- AC-3: c. verify: check:unit-tests",
			"## Checks", "| id | command | timeout | integrate |", "| --- | --- | --- | --- |", "| unit-tests | npm test | 10m | yes |",
			"~~~", "| fake | rm -rf / | | |", "~~~", "## Constraints", "- keep this", "  ```", "  - not an item", "  ```", "## Budget", "```", "max_agent: 1", "```",
		].join("\n"));
		expect(goal.intent).toBe("Run:\n```sh\n# not a heading\n```");
		expect(goal.criteria.map((c) => c.id)).toEqual(["AC-1", "AC-2", "AC-3"]);
		expect(goal.checks.map((c) => c.id)).toEqual(["unit-tests"]);
		expect(goal.constraints).toEqual(["keep this\n  ```\n  - not an item\n  ```"]);
		expect(goal.budget).toEqual({});
	});

	it.each<[string, string, string[]]>([
		["missing title", withCriteria(OK_AC).replace("# Goal: t", "# Something"), [
			"missing title: the first heading must be `# Goal: <one line>`",
			"line 1: unknown heading `# Something`; the only headings are the `# Goal:` title and the sections intent, acceptance criteria, criteria, checks, constraints, out of scope, budget",
		]],
		["empty title", withCriteria(OK_AC).replace("# Goal: t", "# Goal:"), ["line 1: the `# Goal:` title is empty"]],
		["missing criteria", "# Goal: t\n", ["no acceptance criteria: add `- AC-1: <criterion>. verify: check:<id>` lines under `## Acceptance criteria`"]],
		["criterion without id", withCriteria("- no id. verify: check:unit-tests"), ["line 4: a criterion must start with an id such as `AC-1:`"]],
		["criterion without verify", withCriteria("- AC-1: x"), ['line 4: AC-1 has no `verify:`; end it with `verify: check:<id>` or `verify: judge — rubric: "…"`']],
		["duplicate criterion", withCriteria(`${OK_AC}\n- AC-1: y. verify: check:unit-tests`), ["line 5: duplicate criterion id AC-1 (first on line 4)"]],
		["duplicate normalized criterion", withCriteria("- AC-01: x. verify: check:unit-tests\n- AC-1: y. verify: check:unit-tests"), ["line 5: duplicate criterion id AC-1 (first on line 4)"]],
		["bad verify spec", withCriteria("- AC-1: x. verify: tests pass"), ['line 4: AC-1: `verify:` must be `check:<id>[, check:<id>]` or `judge — rubric: "…"`, got "tests pass"']],
		["judge without rubric", withCriteria("- AC-1: x. verify: judge"), ['line 4: AC-1: a judge criterion needs a non-empty rubric: `verify: judge — rubric: "<binary statement>"`']],
		["unknown check", withCriteria("- AC-1: x. verify: check:unit-tests, check:lint"), ['line 4: AC-1 references unknown check "lint" (declared: unit-tests)']],
		["unknown check (none declared)", withCriteria("- AC-1: x. verify: check:lint", ""), ['line 4: AC-1 references unknown check "lint" (declared: none)']],
		["duplicate check id", withCriteria(OK_AC, "| unit-tests | npm test | 10m | yes |\n| unit-tests | npm t | 1m | no |"), ['line 10: duplicate check id "unit-tests" (first on line 9)']],
		["invalid check id", withCriteria(OK_AC, "| unit-tests | npm test | 10m | yes |\n| Unit_Tests | npm t | 1m | no |"), ['line 10: check id "Unit_Tests" must match /^[a-z0-9][a-z0-9-]*$/ (lowercase letters, digits, hyphens)']],
		["bad timeout text", withCriteria(OK_AC, "| unit-tests | npm test | ten minutes | yes |"), ['line 9: check unit-tests: invalid timeout "ten minutes"; use a duration such as 30s, 10m, 1h, or 1h30m']],
		["zero timeout", withCriteria(OK_AC, "| unit-tests | npm test | 0s | yes |"), ['line 9: check unit-tests: invalid timeout "0s"; use a duration such as 30s, 10m, 1h, or 1h30m']],
		["empty command", withCriteria(OK_AC, "| unit-tests |  | 10m | yes |"), ["line 9: check unit-tests has an empty command"]],
		["bad integrate flag", withCriteria(OK_AC, "| unit-tests | npm test | 10m | maybe |"), ['line 9: check unit-tests: integrate must be yes or no, got "maybe"']],
		["missing table columns", "# Goal: t\n## Acceptance criteria\n- AC-1: x. verify: check:a\n## Checks\n| name | cmd |\n| --- | --- |\n| a | true |\n", [
			"line 5: the Checks table header must include `id` and `command` columns (expected `| id | command | timeout | integrate |`)",
			'line 3: AC-1 references unknown check "a" (declared: none)',
		]],
		["non-positive budget", `${withCriteria(OK_AC)}\n## Budget\nmax_agents: 0\nmax_fix_attempts: two\n`, [
			'line 12: budget max_agents must be a positive integer, got "0"', 'line 13: budget max_fix_attempts must be a positive integer, got "two"',
		]],
		["unknown/malformed budget", `${withCriteria(OK_AC)}\n## Budget\nmax_agent: 40\nplenty\n`, [
			'line 12: unknown budget key "max_agent"; allowed keys: max_agents, max_fix_attempts',
			'line 13: budget lines must be `<key>: <positive integer>`, got "plenty"; allowed keys: max_agents, max_fix_attempts',
		]],
		["unclosed fence", `${withCriteria(OK_AC)}\n~~~~\n~~~\n`, ["line 11: code fence `~~~~` is never closed"]],
		["duplicate Checks", `${withCriteria(OK_AC)}## Checks\n| id | command |\n| --- | --- |\n| lint | npm run lint |\n`, ["line 10: duplicate `## Checks` section (first on line 6); merge them into one"]],
		["duplicate Criteria", `${withCriteria(OK_AC)}### Criteria\n- AC-2: y. verify: check:unit-tests\n`, ["line 10: duplicate `### Criteria` section (first on line 3); merge them into one"]],
		["second Checks table", withCriteria(OK_AC, "| unit-tests | npm test | 10m | yes |\n\n| id | command | timeout | integrate |\n| --- | --- | --- | --- |\n| lint | npm run lint | | |"), ["line 11: second table header in Checks (the table starts on line 7); keep every check in one table"]],
		["repeated Checks header", withCriteria(OK_AC, "| unit-tests | npm test | 10m | yes |\n| ID | Command | Timeout | Integrate |"), ["line 10: second table header in Checks (the table starts on line 7); keep every check in one table"]],
	])("rejects %s", (_label, text, expected) => {
		expect(problemsOf(text)).toEqual(expected);
	});

	it("rejects commented criteria, empty rubric, repeated sections, and reports every problem at once", () => {
		expect(problemsOf(withCriteria("<!-- - AC-1: x. verify: check:unit-tests -->"))).toHaveLength(1);
		expect(problemsOf(withCriteria('- AC-1: x. verify: judge — rubric: ""'))).toHaveLength(1);
		for (const h of ["Intent", "Constraints", "Out of scope", "Budget"]) {
			expect(problemsOf(`${withCriteria(OK_AC)}## ${h}\n## ${h}\n`)).toEqual([`line 11: duplicate \`## ${h}\` section (first on line 10); merge them into one`]);
		}
		const problems = problemsOf("## Acceptance criteria\n- AC-1: x\n- AC-2: y. verify: check:nope\n## Checks\n| id | command | timeout | integrate |\n|---|---|---|---|\n| -bad | x | 1d | yes |\n## Budget\nmax_agents: -1\n");
		expect(problems).toHaveLength(6);
		expect(problems[0]).toMatch(/^missing title/);
	});
});

describe("parseDuration, hashGoal, and goalDraft", () => {
	it("parses valid durations and rejects invalid ones", () => {
		for (const [input, ms] of [["30s", 30_000], ["10m", 600_000], ["1h", 3_600_000], [" 1H 30m 5s ", 5_405_000]] as const) expect(parseDuration(input)).toBe(ms);
		for (const bad of ["", "10", "1d", "1.5m", "0m", "m", "30m1h", "10 minutes"]) expect(() => parseDuration(bad), bad).toThrow(/invalid timeout/);
	});

	it("hashes goal.md ignoring trailing whitespace/CRLF/BOM and detecting other edits", () => {
		const base = "# Goal: x\n\n## Intent\nwhy\n";
		expect(hashGoal(base)).toMatch(/^[0-9a-f]{64}$/);
		for (const same of ["# Goal: x  \n\t\n## Intent \nwhy", "# Goal: x\r\n\r\n## Intent\r\nwhy\r\n", `${base}\n\n  \n`, `\uFEFF${base}`]) expect(hashGoal(same)).toBe(hashGoal(base));
		for (const diff of [" # Goal: x\n\n## Intent\nwhy\n", "# Goal: x\n\n\n## Intent\nwhy\n", "# Goal: x\n\n## Intent\nWhy\n", "# Goal:  x\n\n## Intent\nwhy\n", "\n# Goal: x\n\n## Intent\nwhy\n"]) expect(hashGoal(diff)).not.toBe(hashGoal(base));
	});

	it("renders a draft skeleton that validates once completed", () => {
		const draft = goalDraft("Add a --json flag\n");
		expect(draft.startsWith("# Goal: Add a --json flag\n")).toBe(true);
		for (const h of ["## Intent", "## Acceptance criteria", "## Checks", "## Constraints", "## Out of scope", "## Budget"]) expect(draft).toContain(`\n${h}\n`);
		expect(draft).toMatch(/WHEN .* THE SYSTEM SHALL/);
		expect(problemsOf(draft)).toEqual([expect.stringMatching(/^no acceptance criteria/)]);
		const goal = parseGoal(goalDraft("t")
			.replace("## Acceptance criteria\n", "## Acceptance criteria\n- AC-1: WHEN x THE SYSTEM SHALL y. verify: check:unit-tests\n")
			.replace("| --- | --- | --- | --- |\n", "| --- | --- | --- | --- |\n| unit-tests | npm test | 10m | yes |\n"));
		expect(goal.criteria.map((c) => c.id)).toEqual(["AC-1"]);
		expect(goal.checks.map((c) => c.id)).toEqual(["unit-tests"]);
	});
});
