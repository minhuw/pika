import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/agent-runner.js";
import { getAgentConfig, registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { resolveAgentInvocationConfig } from "../src/invocation-config.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";
import { createTempEnv } from "./helpers/suite-a-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const FIXTURES_DIR = resolve(fileURLToPath(new URL("./fixtures", import.meta.url)));
const TEMPLATES_DIR = join(FIXTURES_DIR, ".pi", "agents");
const PARENT_PROMPT = "PARENT_PROMPT_MARKER";
const csv = (val: unknown) =>
	typeof val === "string"
		? val
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean)
		: [];

const SCENARIOS = readdirSync(TEMPLATES_DIR)
	.filter((f) => f.endsWith(".md"))
	.map((file) => {
		const fm = parseFrontmatter<Record<string, unknown>>(readFileSync(join(TEMPLATES_DIR, file), "utf8")).frontmatter;
		return {
			name: file.replace(/\.md$/, ""),
			present: csv(fm.expect_tools_present),
			absent: csv(fm.expect_tools_absent),
			promptContains: csv(fm.expect_prompt_contains),
			promptAbsent: csv(fm.expect_prompt_absent),
		};
	});

describe("ext: / tools: scoping — template-driven e2e (real pi-mono, headless)", () => {
	let env: ReturnType<typeof createTempEnv>;
	let faux: ReturnType<typeof registerFauxProvider>;

	beforeAll(() => {
		env = createTempEnv("subagents-tmpl-", { isolateHome: true });
		process.env.PI_CODING_AGENT_DIR = env.dir;
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
		registerAgents(loadCustomAgents(FIXTURES_DIR));
	});

	afterAll(() => {
		faux.unregister();
		env.restore();
	});

	async function runScenario(agentName: string): Promise<{ active: string[]; prompt: string }> {
		const model = faux.getModel();
		const ctx: any = {
			cwd: FIXTURES_DIR,
			getSystemPrompt: () => PARENT_PROMPT,
			isProjectTrusted: () => true,
			model,
			modelRegistry: fauxModelBackend(model).modelRegistry,
		};
		const resolved = resolveAgentInvocationConfig(getAgentConfig(agentName), { modelFromParams: false } as any);
		let active: string[] = [];
		let prompt = "";
		try {
			await runAgent(ctx, agentName, "go", {
				pi: { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as any,
				model,
				cwd: FIXTURES_DIR,
				isolated: resolved.isolated,
				inheritContext: resolved.inheritContext,
				onSessionCreated: (s) => {
					active = s.getActiveToolNames();
					prompt = s.systemPrompt;
				},
			});
		} catch {}
		return { active, prompt };
	}

	it("every template on disk is discovered, registered, and self-describing", () => {
		expect(SCENARIOS.length).toBe(readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith(".md")).length);
		expect(SCENARIOS.length).toBeGreaterThanOrEqual(6);
		for (const s of SCENARIOS) {
			expect(s.present.length + s.promptContains.length + s.promptAbsent.length).toBeGreaterThan(0);
			const cfg = getAgentConfig(s.name);
			expect(cfg, `template "${s.name}" did not register (parse error or name mismatch?)`).toBeDefined();
			expect(cfg?.name).toBe(s.name);
		}
	});

	it.each(SCENARIOS)(
		"$name → active tools and system prompt match the template",
		async ({ name, present, absent, promptContains, promptAbsent }) => {
			const { active, prompt } = await runScenario(name);
			for (const tool of present) expect(active, `${name}: expected "${tool}" active`).toContain(tool);
			for (const tool of absent) expect(active, `${name}: expected "${tool}" NOT active`).not.toContain(tool);
			for (const s of promptContains) expect(prompt, `${name}: prompt should contain "${s}"`).toContain(s);
			for (const s of promptAbsent) expect(prompt, `${name}: prompt should NOT contain "${s}"`).not.toContain(s);
		},
	);
});
