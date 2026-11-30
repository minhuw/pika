import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager, type PromptTemplate } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { AGENT_PROMPTS, AGENT_RUNTIME_MODULES } from "../../manifest.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const modulesRoot = path.join(root, "packages/agent-modules");
const entry = "./recap/prompts/recap.md";

// Pi's native expander is exported by this module, but not its package entry point.
const { expandPromptTemplate } = await import(
	new URL("./core/prompt-templates.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
) as { expandPromptTemplate: (text: string, templates: PromptTemplate[]) => string };

describe("recap prompt template", () => {
	it("package loads /recap and expands bare and optional focus or time-range arguments", async () => {
		const pkg: { scripts: Record<string, string> } = JSON.parse(
			await readFile(path.join(root, "package.json"), "utf8"),
		);
		expect(AGENT_PROMPTS.filter((item) => item === entry)).toHaveLength(1);
		expect(AGENT_RUNTIME_MODULES.some((item) => item.includes("recap/"))).toBe(false);
		expect(pkg.scripts["test:recap"]).toBe("vitest run packages/agent-modules/recap");
		const vitestTargets = pkg.scripts.test.split(" && ").find((step) => step.startsWith("vitest run "))?.split(/\s+/) ?? [];
		expect(vitestTargets).toContain("packages/agent-modules/recap");

		const temporary = await mkdtemp(path.join(os.tmpdir(), "pi-recap-"));
		try {
			const cwd = path.join(temporary, "project");
			const agentDir = path.join(temporary, "agent");
			await mkdir(cwd);
			await mkdir(agentDir);
			const loader = new DefaultResourceLoader({
				cwd, agentDir, settingsManager: SettingsManager.inMemory(),
				noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
				additionalPromptTemplatePaths: AGENT_PROMPTS.map((item) => path.resolve(modulesRoot, item)),
			});
			await loader.reload();
			const { prompts, diagnostics } = loader.getPrompts();
			expect(diagnostics).toEqual([]);
			const matches = prompts.filter((prompt) => prompt.name === "recap");
			expect(matches).toHaveLength(1);
			const [prompt] = matches;
			expect(prompt.filePath).toBe(path.resolve(modulesRoot, entry));
			expect(prompt.description).toBe("Recap this session's goal, recent progress, and where to pick up after a break");
			expect(prompt.argumentHint).toBe("[focus or time range]");

			for (const [command, argumentsText] of [
				["/recap", ""],
				["/recap focus on the test failures", "focus on the test failures"],
				["/recap since the last recap", "since the last recap"],
				['/recap "keep literal $1"', "keep literal $1"],
			]) {
				const expanded = expandPromptTemplate(command, prompts);
				expect(expanded).toBe(prompt.content.replace("$ARGUMENTS", () => argumentsText));
				expect(expanded).toMatch(/only to this invocation, not as permanent session rules/);
				expect(expanded).toMatch(/do not continue the underlying task, call tools, launch agents, or change files or session settings\. Finish after the recap\./);
				expect(expanded).toMatch(/Optional arguments narrow the topic or time range of the recap; they do not authorize investigation or execution\./);
				expect(expanded).toMatch(/nothing to recap yet and stop; do not infer a task from repository instructions or search other sessions\./);
			}
		} finally {
			await rm(temporary, { recursive: true, force: true });
		}
	});
});
