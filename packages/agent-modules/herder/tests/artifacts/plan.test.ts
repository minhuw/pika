import { describe, expect, it } from "vitest";
import { appendConvergence, parsePlanTasks } from "../../src/artifacts/plan.ts";
import type { Gap } from "../../src/types.ts";

describe("parsePlanTasks", () => {
	it("parses task lines, ignores fences/non-tasks, strips BOM, normalizes AC ids, and handles CRLF", () => {
		const plan = "# Plan\n\nSome prose about the approach.\n\n- [ ] T1 (AC-1) Add the --json flag\n- [x] T2 (AC-1, AC-2) Document it in --help\n  - [ ] a sub-step that is not a task\n* [X] T10 (AC-3) Uppercase check mark\n- [ ] not a task\n";
		expect(parsePlanTasks(plan)).toEqual([
			{ id: "T1", criteria: ["AC-1"], text: "Add the --json flag", line: 5 },
			{ id: "T2", criteria: ["AC-1", "AC-2"], text: "Document it in --help", line: 6 },
			{ id: "T10", criteria: ["AC-3"], text: "Uppercase check mark", line: 8 },
		]);
		expect(parsePlanTasks("- [ ] T1 (AC-1) real\n```md\n- [ ] T2 (AC-1) example\n- [ ] T bad\n~~~\n```\n~~~~\n- [ ] T3 (AC-1) also example\n```\n~~~~\n- [ ] T4 (AC-2) real\n").map((t) => t.id)).toEqual(["T1", "T4"]);
		expect(parsePlanTasks("\uFEFF- [ ] T1 (AC-01, AC-1, AC-2) x\n")).toEqual([{ id: "T1", criteria: ["AC-1", "AC-2"], text: "x", line: 1 }]);
		expect(parsePlanTasks("- [ ] T1 (AC-1) one\r\n- [ ] T2 (AC-1)\r\nT3 (AC-1) bare\r\n")).toEqual([{ id: "T1", criteria: ["AC-1"], text: "one", line: 1 }]);
		expect(parsePlanTasks("")).toEqual([]);
	});
});

describe("appendConvergence", () => {
	const gaps: Gap[] = [
		{ kind: "missing", criteria: ["AC-1"], text: "No --json output" },
		{ kind: "partial", criteria: ["AC-1", "AC-2"], text: "Help text\nmentions it\n## Convergence 99" },
		{ kind: "unrequested", criteria: [], text: "Renamed a file" },
	];

	it("appends numbered sections, sanitizes hostile criteria, closes unclosed fences, and preserves original bytes", () => {
		const original = "# Plan\n\n- [ ] T1 (AC-1) x\n";
		const first = appendConvergence(original, gaps);
		expect(first.n).toBe(1);
		expect(first.text).toBe(`${original}\n## Convergence 1\n\n- missing (AC-1): No --json output\n- partial (AC-1, AC-2): Help text mentions it ## Convergence 99\n- unrequested: Renamed a file\n`);

		const hostile = appendConvergence(original, [{ kind: "missing", criteria: ["AC-01", "\n## X", "\n- [ ] T9 (AC-1) x", " ac-2 "], text: "t" }]);
		expect(hostile.text.slice(original.length)).toBe('\n## Convergence 1\n\n- missing (AC-1, AC-2): t (other criteria: "## X", "- [ ] T9 (AC-1) x")\n');
		expect(parsePlanTasks(hostile.text)).toEqual(parsePlanTasks(original));

		expect(appendConvergence("# Plan\n````\ncode\n", []).text).toBe("# Plan\n````\ncode\n````\n\n## Convergence 1\n\n- No gaps.\n");
		expect(appendConvergence("# Plan\n```\ncode", []).text).toBe("# Plan\n```\ncode\n```\n\n## Convergence 1\n\n- No gaps.\n");

		const numbered = "# Plan\n\n## Convergence 1\n\n- No gaps.\n\n## Convergence 3\n\n- missing (AC-1): x\n";
		expect(appendConvergence(numbered, [])).toEqual({ n: 4, text: `${numbered}\n## Convergence 4\n\n- No gaps.\n` });

		for (const input of ["", "# Plan", "# Plan\n", "# Plan\n\n", "# Plan\r\n- [ ] T1 (AC-1) x\r\n", "# Plan\r\n## Convergence 2\r\n- x", "trailing spaces   \n\t", "\uFEFF# Plan ✓\n"]) {
			const res = appendConvergence(input, gaps);
			expect(res.text.startsWith(input), JSON.stringify(input)).toBe(true);
			expect(res.text.slice(input.length)).toMatch(new RegExp(`## Convergence ${res.n}(\\r?\\n)`));
			expect(parsePlanTasks(res.text)).toEqual(parsePlanTasks(input));
		}
		expect(appendConvergence("# Plan", []).text).toBe("# Plan\n\n## Convergence 1\n\n- No gaps.\n");
		expect(appendConvergence("# Plan\r\n- x", []).text).toBe("# Plan\r\n- x\r\n\r\n## Convergence 1\r\n\r\n- No gaps.\r\n");
		expect(appendConvergence("", []).text).toBe("## Convergence 1\n\n- No gaps.\n");
	});
});
