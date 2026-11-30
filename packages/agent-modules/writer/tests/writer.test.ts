import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager, type PromptTemplate } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { AGENT_PROMPTS, AGENT_RUNTIME_MODULES, AGENT_SKILLS } from "../../manifest.ts";

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const modulesRoot = path.join(repositoryRoot, "packages/agent-modules");
const writerRoot = path.join(modulesRoot, "writer");
const descriptions = {
	"conference-reviewer": "Review a paper as a top-tier systems conference reviewer.",
	evaluate: "Score research-paper text for flow, structure, and clarity.",
	"grammar-checker": "Scan and fix typos, grammar, and awkward academic phrasing.",
	"paper-validator": "Review a paper draft for weaknesses, evidence gaps, and structure.",
	polish: "Polish academic text for grammar, fluency, and conference style.",
	selection: "Propose scored word or phrase candidates for a placeholder.",
	summary: "Summarize research-paper text while preserving technical claims.",
	validation: "Validate whether a marked word or phrase fits academic usage.",
};
const names = Object.keys(descriptions);

// Pi's native expansion helper is exported by this module, but not its package entry point.
const { expandPromptTemplate } = await import(
	new URL("./core/prompt-templates.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
) as { expandPromptTemplate: (text: string, templates: PromptTemplate[]) => string };

describe("writer prompt templates", () => {
	it("package loads eight explicit native Writer prompts without runtime or skills", async () => {
		expect(AGENT_PROMPTS.filter((entry) => entry.includes("writer/"))).toEqual(
			names.map((name) => `./writer/prompts/${name}.md`),
		);
		expect(AGENT_RUNTIME_MODULES.some((entry) => entry.includes("writer/"))).toBe(false);
		expect(AGENT_SKILLS.some((entry) => entry.includes("writer/"))).toBe(false);
		expect((await readdir(path.join(writerRoot, "prompts"))).sort()).toEqual(names.map((name) => `${name}.md`).sort());

		const temporary = await mkdtemp(path.join(os.tmpdir(), "pi-writer-prompts-"));
		try {
			const cwd = path.join(temporary, "project");
			const agentDir = path.join(temporary, "agent");
			await mkdir(cwd);
			await mkdir(agentDir);
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				noExtensions: true,
				noSkills: true,
				noThemes: true,
				noContextFiles: true,
				noPromptTemplates: true,
				additionalPromptTemplatePaths: AGENT_PROMPTS.map((entry) => path.resolve(modulesRoot, entry)),
			});
			await loader.reload();
			const { prompts, diagnostics } = loader.getPrompts();
			expect(diagnostics).toEqual([]);
			for (const [name, description] of Object.entries(descriptions)) {
				const matches = prompts.filter((prompt) => prompt.name === name);
				expect(matches).toHaveLength(1);
				const [prompt] = matches;
				expect(prompt.filePath).toBe(path.join(writerRoot, "prompts", `${name}.md`));
				expect(prompt.description).toBe(description);
				expect(prompt.argumentHint).toBe("[task or excerpt]");
				expect(prompt.content).toMatch(/only to this invocation, not as permanent session rules/);
				expect(prompt.content).toMatch(/Writing task or excerpt:\n\$ARGUMENTS\s*$/);
				expect(prompt.content).not.toMatch(/<skill\b|SKILL\.md|^description:|When to Use This Skill/m);
				for (const [args, expandedArgs] of [
					["", ""],
					["introduction.tex", "introduction.tex"],
					['"the abstract"   and conclusion', "the abstract and conclusion"],
					['"The system achieves [word_to_select] and <good> results; $1 stays literal."', "The system achieves [word_to_select] and <good> results; $1 stays literal."],
				]) {
					expect(expandPromptTemplate(`/${name}${args ? ` ${args}` : ""}`, prompts)).toBe(
						prompt.content.replace("$ARGUMENTS", () => expandedArgs),
					);
				}
			}
		} finally {
			await rm(temporary, { recursive: true, force: true });
		}
	});

	it("templates retain core writing workflows and constraints", async () => {
		const guidance: Record<string, RegExp[]> = {
			"conference-reviewer": [/Paper Summary/, /Strengths/, /Weaknesses/, /Questions for Authors/, /Overall Recommendation/, /Confidence Level/, /Score should match written feedback/, /Admit when outside your expertise/],
			evaluate: [/without modifying the original content/, /five dimensions/, /overall quality score \(0-100\)/, /Bad-first Approach/, /Only suggest significant improvements/, /estimated score impact/],
			"grammar-checker": [/Pass 1: Typos and Spelling/, /Pass 2: Grammar Errors/, /Pass 3: Inappropriate Words and Phrases/, /Pass 4: Awkward Expressions/, /Pass 5: Academic Writing Style/, /Do not modify LaTeX commands or environments/, /Only flag genuine errors/, /Corrected Text/],
			"paper-validator": [/six key areas/, /Always include file paths and line numbers/, /Read Paper Files/, /Search for Patterns/, /Analyze Structure/, /Only make edits if explicitly requested/, /Avoid pedantic or nit-picking/],
			polish: [/preserving technical accuracy and LaTeX integrity/, /Avoid hyphens for connecting independent clauses/, /Prefer active voice/, /Define on first use/, /Change Justification/, /No significant improvements needed/, /Preserve the author's intended meaning/],
			selection: [/three distinct candidate words or short phrases/, /\[word_to_select\]/, /Preference score.*0-100/, /Meaning and nuance/, /Suitability reasoning/, /Usage context/, /Explain trade-offs between candidates/],
			summary: [/maintaining technical accuracy/, /2-5 sentences/, /1-2 sentences/, /Avoid editorializing or adding opinions/, /Do not introduce information not in the source text/],
			validation: [/`<>` delimiters/, /confidence score \(0-100\)/, /If Score > 80/, /If Score ≤ 80/, /Provide 2-3 better candidates/, /Be honest about scores/],
		};
		for (const [name, patterns] of Object.entries(guidance)) {
			const prompt = await readFile(path.join(writerRoot, "prompts", `${name}.md`), "utf8");
			for (const pattern of patterns) expect(prompt, `${name}: ${pattern}`).toMatch(pattern);
		}
	});

	it("documentation lists every command and explains native template migration", async () => {
		const readme = await readFile(path.join(writerRoot, "README.md"), "utf8");
		expect(readme).toMatch(/\[claude-writer\]\(https:\/\/github\.com\/minhuw\/claude-writer\)/);
		for (const name of names) {
			expect(readme).toMatch(new RegExp(`^\\| \`/${name}\` \\|`, "m"));
			expect(readme).toMatch(new RegExp(`^/${name}`, "m"));
		}
		for (const pattern of [/--prompt-template/, /extensions\/writer\/index\.ts/, /\/skill:<name>/, /Package filters/, /\/reload/]) {
			expect(readme).toMatch(pattern);
		}
	});
});
