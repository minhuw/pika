import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preloadSkills } from "../src/skill-loader.js";
import { createTempDirs, saveEnv, writeFiles } from "./helpers/suite-b-fixtures.js";

describe("preloadSkills", () => {
	const temps = createTempDirs("pi-skill-test-");
	let tmpDir: string;
	let restoreEnv: () => void;

	beforeEach(() => {
		tmpDir = temps.dir();
		restoreEnv = saveEnv(["PI_CODING_AGENT_DIR"]);
		process.env.PI_CODING_AGENT_DIR = join(tmpDir, "user-agent-dir");
	});
	afterEach(() => {
		restoreEnv();
		temps.cleanup();
	});

	const projectRoot = () => join(tmpDir, ".pi", "skills");
	const P = ".pi/skills";
	const G = "user-agent-dir/skills";
	const A = ".agents/skills";

	it("returns empty array for empty skill list", () => {
		expect(preloadSkills([], tmpDir)).toEqual([]);
	});

	it.each([
		["flat .md (project)", `${P}/api-conventions.md`, "# API Conventions", "api-conventions", "API Conventions"],
		["<name>/SKILL.md (project)", `${P}/writing-go/SKILL.md`, "# Writing Go", "writing-go", "Writing Go"],
		["<name>/SKILL.md (global)", `${G}/writing-python/SKILL.md`, "# Writing Python", "writing-python", "Writing Python"],
		["flat .md (global)", `${G}/shell-tips.md`, "use rg", "shell-tips", "use rg"],
		["nested SKILL.md (global)", `${G}/dev-tools/using-modern-cli/SKILL.md`, "# Modern CLI", "using-modern-cli", "Modern CLI"],
		["SKILL.md (.agents/skills)", `${A}/writing-rust/SKILL.md`, "# Writing Rust", "writing-rust", "Writing Rust"],
		["nested SKILL.md (project)", `${P}/dev-tools/using-modern-cli/SKILL.md`, "# Modern CLI", "using-modern-cli", "Modern CLI"],
	] as const)("loads %s", (_label, relPath, body, name, expected) => {
		writeFiles(tmpDir, { [relPath]: body });
		const content = preloadSkills([name], tmpDir)[0].content;
		if (name === "shell-tips") expect(content).toBe(expected);
		else expect(content).toContain(expected);
	});

	it.each([
		["ignores .txt files", { [`${P}/error-handling.txt`]: "no" }, "error-handling"],
		["ignores extensionless files", { [`${P}/bare-skill`]: "no" }, "bare-skill"],
		["does not nest into sibling skill dir", { [`${P}/outer/SKILL.md`]: "o", [`${P}/outer/target/SKILL.md`]: "h" }, "target"],
		["skips node_modules", { [`${P}/node_modules/some-pkg/leaked/SKILL.md`]: "no" }, "leaked"],
		["skips dotfile dirs", { [`${P}/.hidden-tree/buried/SKILL.md`]: "no" }, "buried"],
		["returns fallback for missing", {}, "nonexistent"],
	] as const)("%s", (_label, files, name) => {
		writeFiles(tmpDir, files);
		expect(preloadSkills([name], tmpDir)[0]).toMatchObject({ name, content: expect.stringContaining("not found") });
	});

	it.each([
		[".pi/skills over .agents/skills", `${P}/shared/SKILL.md`, "from-pi", `${A}/shared/SKILL.md`, "from-agents", "shared", "from-pi"],
		["project over global", `${P}/shared/SKILL.md`, "from-project", `${G}/shared/SKILL.md`, "from-global", "shared", "from-project"],
		["shallower match", `${P}/z-deep/nested/collide/SKILL.md`, "deep", `${P}/a-shallow/collide/SKILL.md`, "shallow", "collide", "shallow"],
		["alphabetical tie-break", `${P}/b-sibling/tie/SKILL.md`, "b", `${P}/a-sibling/tie/SKILL.md`, "a", "tie", "a"],
	] as const)("prefers %s", (_label, p1, c1, p2, c2, name, expected) => {
		writeFiles(tmpDir, { [p1]: c1, [p2]: c2 });
		expect(preloadSkills([name], tmpDir)[0].content).toBe(expected);
	});

	it("descends past empty same-named dir and loads multiple skills", () => {
		mkdirSync(join(projectRoot(), "foo"), { recursive: true });
		writeFiles(tmpDir, { [`${P}/foo/inner/foo/SKILL.md`]: "deeper", [`${P}/a.md`]: "Content A", [`${P}/b/SKILL.md`]: "Content B" });
		expect(preloadSkills(["foo"], tmpDir)[0].content).toBe("deeper");
		expect(preloadSkills(["a", "b"], tmpDir).map((r) => r.content)).toEqual(["Content A", expect.stringContaining("Content B")]);
	});

	it("skips unsafe skill names while still loading valid ones alongside them", () => {
		for (const bad of ["../../etc/passwd", "sub/dir", "sub\\dir", "my skill", ".hidden", "", "a".repeat(129)]) {
			expect(preloadSkills([bad], tmpDir)[0].content).toContain("path traversal");
		}
		writeFiles(tmpDir, { [`${P}/legit.md`]: "Good content" });
		const res = preloadSkills(["../evil", "legit"], tmpDir);
		expect(res[0].content).toContain("path traversal");
		expect(res[1].content).toBe("Good content");
	});

	it("rejects symlinked flat files, skill dirs, inner SKILL.md, and symlinked skill root", () => {
		mkdirSync(projectRoot(), { recursive: true });
		const secret = join(tmpDir, "secret.md");
		writeFileSync(secret, "TOP SECRET");
		symlinkSync(secret, join(projectRoot(), "evil.md"));
		writeFiles(join(tmpDir, "real-skill"), { "SKILL.md": "TOP SECRET" });
		symlinkSync(join(tmpDir, "real-skill"), join(projectRoot(), "evil-dir"));
		mkdirSync(join(projectRoot(), "evil-inner"), { recursive: true });
		symlinkSync(secret, join(projectRoot(), "evil-inner", "SKILL.md"));
		for (const name of ["evil", "evil-dir", "evil-inner"]) {
			const c = preloadSkills([name], tmpDir)[0].content;
			expect(c).toContain("not found");
			expect(c).not.toContain("TOP SECRET");
		}

		const tmp2 = temps.dir();
		const realRoot = join(tmp2, "elsewhere");
		writeFiles(realRoot, { "leaked-flat.md": "TOP SECRET FLAT", "leaked-dir/SKILL.md": "TOP SECRET DIR" });
		mkdirSync(join(tmp2, ".pi"), { recursive: true });
		symlinkSync(realRoot, join(tmp2, ".pi", "skills"));
		for (const name of ["leaked-flat", "leaked-dir"]) {
			const c = preloadSkills([name], tmp2)[0].content;
			expect(c).toContain("not found");
			expect(c).not.toContain("TOP SECRET");
		}
	});
});
