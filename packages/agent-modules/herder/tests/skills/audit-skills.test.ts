// The bundled herder-improve and herder-simplify audit skills: metadata, references, and the Herder flow they follow.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadSkillsFromDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { auditSkillDir } from "../../src/adapter/prompts.ts";

const SKILLS = [
	{ kind: "improve", name: "herder-improve", references: ["references/audit-playbook.md"], extra: ["LICENSE.md", "UPSTREAM.md"] },
	{ kind: "simplify", name: "herder-simplify", references: ["references/simplification-playbook.md"], extra: [] },
] as const;
const V1_TERMS = new RegExp([
	"\\bFire\\b", "\\bGrill\\b", "\\bJudges?\\b", "\\bImplementers?\\b", "herder_plan", "Plan V2", "herder-plans", "CONTEXT\\.md", "herder-validate",
	"worker authority", "worker setup", "\\b[AVT] rows\\b", "\\bT definitions?\\b", "STOP condition", "spike plan", "final[- ]manager", "\\breservations?\\b",
	"planText", "PlanContract", "GitDriver", "leak/", "operator attention", "acceptance-phase", "suggested[- ]route", "binding design", "gate-passing prerequisite",
	"Implementation route", "Escalation and handoff", "Starting conditions", "Write paths", "\\b[AV][1-9]\\d*\\b",
].join("|"));

describe("Herder v1 vocabulary", () => {
	it("flags v1 plan terms but not Herder's own vocabulary", () => {
		for (const phrase of ["Run /herder-validate first", "worker authority for restoration", "add A rows and V rows", "the T definitions", "a STOP condition", "write a spike plan", "the final-manager gate", "a path reservation", "the Judge decides"]) expect(phrase).toMatch(V1_TERMS);
		const herder = readFileSync(join(auditSkillDir("improve"), "..", "herder", "SKILL.md"), "utf8");
		for (const text of [herder, "- [ ] T1 (AC-1) Preserve the contract", "verify: judge — rubric", "no spike leftovers", "the preserved behavior"]) expect(text).not.toMatch(V1_TERMS);
	});
});

describe.each(SKILLS)("$name", ({ kind, name, references, extra }) => {
	const dir = auditSkillDir(kind), text = readFileSync(join(dir, "SKILL.md"), "utf8");

	it("loads frontmatter, ships references under 400 lines, and contains no v1 concepts", () => {
		const { frontmatter } = parseFrontmatter<Record<string, unknown>>(text);
		expect(frontmatter.name).toBe(name);
		expect(String(frontmatter.description).length).toBeGreaterThan(40);
		const { skills, diagnostics } = loadSkillsFromDir({ dir: join(dir, ".."), source: "test" });
		expect(skills.map((skill) => skill.name)).toContain(name);
		expect(diagnostics.filter((item) => item.path?.startsWith(dir))).toEqual([]);
		for (const path of [...references, ...extra]) expect(existsSync(join(dir, path)), path).toBe(true);
		for (const path of references) expect(text).toContain(path);
		expect(text.split("\n").length).toBeLessThan(400);
		if (kind === "improve") expect(readFileSync(join(dir, "LICENSE.md"), "utf8")).toContain("MIT License");
		for (const path of ["SKILL.md", ...references, ...extra]) expect(readFileSync(join(dir, path), "utf8"), path).not.toMatch(V1_TERMS);
	});

	it("ends in a picked Herder run", () => {
		for (const term of ["herder_pick_findings", 'herder_run { action: "start", goal }', 'herder_run { action: "approve_goal" }', "--auto", "--lang", "`branch`", "disjoint.js", "/herder <goal>"]) expect(text).toContain(term);
		for (const pattern of [
			/cancelled or selected none, stop: start no run/,
			/recommended findings and every finding they depend on, transitively/,
			/Checks that prove one finding get `integrate: no` and are that task's `gate`/,
			/`max_agents` about 5 per selected finding .* at most 400/,
			/more than about 15 findings are selected, say so and recommend narrowing/,
			/These rules bind the audit, until `herder_run \{ action: "start" \}`/,
		]) expect(text).toMatch(pattern);
	});
});
