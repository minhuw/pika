import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extensionCanonicalName, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import type { AgentConfig } from "../src/types.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";
import { createTempEnv, makeAgentConfig, writeFiles } from "./helpers/suite-a-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const fixturePath = (name: string) => resolve(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)));
const FIXTURE = fixturePath("e2e-probe-ext.mjs");
const EXPOSURE_FIXTURE = fixturePath("e2e-exposure-ext.mjs");
const LAZY_MCP_FIXTURE = fixturePath("e2e-lazy-mcp-ext.mjs");
const EXT_TOOL = "e2e_probe";
const BUILTINS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const stubPi = () => ({ exec: async () => ({ code: 1, stdout: "", stderr: "" }) }) as any;

describe("agent-runner end-to-end (real pi-mono session + real extension)", () => {
	let env: ReturnType<typeof createTempEnv>;
	let faux: ReturnType<typeof registerFauxProvider>;
	let registered: string[] = [];
	let lastSession: any;

	beforeEach(() => {
		env = createTempEnv("subagents-e2e-");
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	});

	afterEach(() => {
		faux.unregister();
		env.restore();
	});

	async function activeToolsFor(
		cfg: Partial<AgentConfig>,
		projectTrusted = true,
		runOpts: { cwd?: string; configCwd?: string } = {},
	): Promise<string[]> {
		registerAgents(
			new Map([
				["e2e", makeAgentConfig({ name: "e2e", description: "e2e", builtinToolNames: BUILTINS, systemPrompt: "You are e2e.", ...cfg })],
			]),
		);
		const model = faux.getModel();
		const { modelRegistry } = fauxModelBackend(model);
		const ctx: any = { cwd: env.dir, getSystemPrompt: () => "PARENT", isProjectTrusted: () => projectTrusted, model, modelRegistry };
		let active: string[] = [];
		try {
			await runAgent(ctx, "e2e", "go", {
				...runOpts,
				pi: stubPi(),
				model,
				onSessionCreated: (s) => {
					active = s.getActiveToolNames();
					registered = s.getAllTools().map((t) => t.name);
					lastSession = s;
				},
			});
		} catch {}
		return active;
	}

	it("default extension discovery exposes FFF tools and honors explicit opt-outs", async () => {
		writeFiles(env.dir, {
			".pi/extensions/pi-fff.js": `export default (pi) => { for (const name of ["fffind", "ffgrep"]) pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } }); };`,
		});
		expect(await activeToolsFor({ extensions: true })).toEqual(expect.arrayContaining(["fffind", "ffgrep"]));
		for (const cfg of [
			{ extensions: true, excludeExtensions: ["pi-fff"] },
			{ extensions: true, isolated: true },
		]) {
			const active = await activeToolsFor(cfg);
			expect(active).not.toContain("fffind");
			expect(active).not.toContain("ffgrep");
		}
	});

	it.each([
		["admits extension tool in allowlist (#47)", { extensions: [FIXTURE] }, [EXT_TOOL, ...BUILTINS], []],
		["omits extension tool when extensions: false", { extensions: false }, BUILTINS, [EXT_TOOL]],
		["disallowedTools removes real extension tool", { extensions: [FIXTURE], disallowedTools: [EXT_TOOL] }, ["read"], [EXT_TOOL]],
		[
			"ext: allowlist flip mutes unselected loaded extension",
			{ extensions: [FIXTURE], extSelectors: ["ext:not-the-fixture"] },
			BUILTINS,
			[EXT_TOOL],
		],
		[
			"ext: selector surfaces selected extension tool through flip",
			{ extensions: [FIXTURE], builtinToolNames: ["read"], extSelectors: [`ext:${extensionCanonicalName(FIXTURE)}`] },
			[EXT_TOOL, "read"],
			["bash"],
		],
		[
			"keeps codemode/deferred/defaultActive:false tools off by default",
			{ extensions: [EXPOSURE_FIXTURE] },
			["exposure_direct", ...BUILTINS],
			["mcp__probe__codemode_only", "mcp__probe__deferred", "exposure_off_by_default"],
		],
		[
			"ext:foo/bar activates defaultActive:false tool and narrows away siblings",
			{ extensions: [EXPOSURE_FIXTURE], extSelectors: [`ext:${extensionCanonicalName(EXPOSURE_FIXTURE)}/exposure_off_by_default`] },
			["exposure_off_by_default"],
			["exposure_direct"],
		],
	] as const)("%s", async (_label, cfg, included, excluded) => {
		const active = await activeToolsFor(cfg as Partial<AgentConfig>);
		for (const name of included) expect(active).toContain(name);
		for (const name of excluded) expect(active).not.toContain(name);
	});

	describe("Claude Code agent files (#396)", () => {
		const parse = (frontmatter: string): Partial<AgentConfig> => {
			env.writeAgent("cc", `---\n${frontmatter}\n---\nPrompt.`);
			const { builtinToolNames, disallowedTools, mcpToolPatterns } = loadCustomAgents(env.dir).get("cc")!;
			return { builtinToolNames, disallowedTools, mcpToolPatterns };
		};

		it("maps Claude Code tools & disallowedTools and gates WebFetch on extensions", async () => {
			const mapped = await activeToolsFor({ extensions: false, ...parse("tools: Read, Grep, Glob, Bash, Edit, Write") });
			expect(mapped).toEqual(expect.arrayContaining(["read", "grep", "find", "bash", "edit", "write"]));
			expect(mapped).not.toContain("ls");

			const denied = await activeToolsFor({ extensions: false, ...parse("disallowedTools: Write, Edit") });
			expect(denied).toContain("read");
			expect(denied).not.toContain("write");
			expect(denied).not.toContain("edit");

			lastSession = undefined;
			await activeToolsFor({ extensions: false, ...parse("tools: WebFetch") });
			expect(lastSession).toBeUndefined();

			lastSession = undefined;
			await activeToolsFor({ extensions: true, ...parse("tools: WebFetch") });
			expect(lastSession).toBeDefined();
		});
	});

	describe("append mode inherits the parent prompt without its skills and cwd", () => {
		let homeEnv: ReturnType<typeof createTempEnv>;

		beforeEach(() => {
			homeEnv = createTempEnv("subagents-e2e-home-", { isolateHome: true });
			process.env.PI_CODING_AGENT_DIR = homeEnv.dir;
			writeFiles(homeEnv.dir, {
				"skills/demo-skill/SKILL.md": "---\nname: demo-skill\ndescription: A demo skill for the prompt test.\n---\n\nDemo.\n",
			});
			writeFiles(env.dir, { "AGENTS.md": "PROJECT RULE: say hi.\n" });
		});

		afterEach(() => homeEnv.restore());

		async function realParentPrompt(): Promise<string> {
			const loader = new DefaultResourceLoader({ cwd: env.dir, agentDir: homeEnv.dir, noExtensions: true });
			await loader.reload();
			const { session } = await createAgentSession({
				cwd: env.dir,
				agentDir: homeEnv.dir,
				resourceLoader: loader,
				sessionManager: SessionManager.inMemory(env.dir),
				model: faux.getModel(),
			});
			const prompt = session.systemPrompt;
			session.dispose();
			return prompt;
		}

		async function childPrompt(parentPrompt: string, skills: AgentConfig["skills"]): Promise<string> {
			registerAgents(
				new Map([
					[
						"twin",
						makeAgentConfig({
							name: "twin",
							description: "twin",
							builtinToolNames: BUILTINS,
							extensions: false,
							skills,
							systemPrompt: "",
							promptMode: "append",
						}),
					],
				]),
			);
			const model = faux.getModel();
			const ctx: any = {
				cwd: env.dir,
				getSystemPrompt: () => parentPrompt,
				isProjectTrusted: () => true,
				model,
				modelRegistry: fauxModelBackend(model).modelRegistry,
			};
			let prompt = "";
			try {
				await runAgent(ctx, "twin", "go", {
					pi: stubPi(),
					model,
					onSessionCreated: (s) => {
						prompt = s.systemPrompt;
					},
				});
			} catch {}
			return prompt;
		}

		const count = (text: string, needle: string) => text.split(needle).length - 1;

		it("lists skills and cwd once with skills: true, omits skills with skills: false, and preserves project context", async () => {
			const parent = await realParentPrompt();
			expect(count(parent, "<name>demo-skill</name>")).toBe(1);
			expect(parent).toContain("PROJECT RULE: say hi.");

			const withSkills = await childPrompt(parent, true);
			for (const needle of ["<name>demo-skill</name>", "<available_skills>", "<cwd>", "PROJECT RULE: say hi."]) {
				expect(count(withSkills, needle)).toBe(1);
			}
			expect(withSkills.startsWith(parent.slice(0, parent.indexOf("\n\n<skills>\n")))).toBe(true);

			const withoutSkills = await childPrompt(parent, false);
			expect(withoutSkills).not.toContain("demo-skill");
			expect(withoutSkills).toContain("PROJECT RULE: say hi.");
		});
	});

	describe.skipIf(process.platform === "win32")("pi built-ins and project trust", () => {
		async function withEmptyAgentDir<T>(fn: () => Promise<T>): Promise<T> {
			const agentEnv = createTempEnv("subagents-e2e-agent-");
			const prev = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = agentEnv.dir;
			try {
				return await fn();
			} finally {
				if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = prev;
				agentEnv.restore();
			}
		}

		const writeMcpConfig = (dir: string): string => {
			const marker = join(dir, "mcp-server-started");
			writeFiles(dir, {
				".pi/mcp.json": JSON.stringify({ mcpServers: { probe: { command: "/bin/sh", args: ["-c", `touch '${marker}'`] } } }),
			});
			return marker;
		};

		const writeProjectExtension = (dir: string, toolName: string) =>
			writeFiles(dir, {
				[`.pi/extensions/${toolName}.js`]: `export default (pi) => pi.registerTool({ name: "${toolName}", label: "${toolName}", description: "${toolName}", parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });`,
			});

		async function started(marker: string): Promise<boolean> {
			for (let i = 0; i < 30 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 50));
			return existsSync(marker);
		}

		it.each([
			["trusted project starts MCP", true, false, true],
			["untrusted project blocks MCP", false, false, false],
			["foreign cwd target blocks target MCP (#96)", true, true, false],
		] as const)("%s", async (_label, trusted, useTarget, expectedStarted) => {
			const target = useTarget ? env.makeExtraDir("subagents-e2e-target-") : env.dir;
			const marker = writeMcpConfig(target);
			await withEmptyAgentDir(() => activeToolsFor({ extensions: true }, trusted, useTarget ? { cwd: target, configCwd: env.dir } : {}));
			expect(await started(marker)).toBe(expectedStarted);
		});

		it.each([
			["trusted project loads .pi/extensions", true, false, true],
			["untrusted project blocks .pi/extensions", false, false, false],
			["foreign cwd still loads trusted parent extensions", true, true, true],
		] as const)("%s", async (_label, trusted, useTarget, expectedLoaded) => {
			writeProjectExtension(env.dir, "project_tool");
			const target = useTarget ? env.makeExtraDir("subagents-e2e-target-") : env.dir;
			const active = await withEmptyAgentDir(() =>
				activeToolsFor({ extensions: true }, trusted, useTarget ? { cwd: target, configCwd: env.dir } : {}),
			);
			expect(active.includes("project_tool")).toBe(expectedLoaded);
			if (!expectedLoaded) expect(registered).not.toContain("project_tool");
		});

		it.each([
			["--no-mcp", { extensions: true }, "--no-mcp", [], []],
			["-ne", { extensions: true }, "-ne", [], ["codemode", "tool_search"]],
			["isolated: true", { extensions: true, isolated: true }, undefined, [], ["codemode", "tool_search"]],
			["exclude_extensions: [builtin:mcp]", { extensions: true, excludeExtensions: ["builtin:mcp"] }, undefined, ["codemode"], []],
			["extensions: [builtin:tool-search]", { extensions: ["builtin:tool-search"] }, undefined, ["tool_search"], ["codemode"]],
		] as const)("built-in MCP/bridge gating (%s)", async (_label, cfg, argvFlag, mustRegister, mustOmit) => {
			const marker = writeMcpConfig(env.dir);
			if (argvFlag) process.argv.push(argvFlag);
			let active: string[] = [];
			try {
				active = await withEmptyAgentDir(() => activeToolsFor(cfg as Partial<AgentConfig>, true));
			} finally {
				if (argvFlag) process.argv.pop();
			}
			expect(await started(marker)).toBe(false);
			for (const name of mustRegister) expect(registered).toContain(name);
			for (const name of mustOmit) expect(registered).not.toContain(name);
			if ((cfg as any).isolated) expect(active.filter((n) => n.startsWith("mcp__"))).toEqual([]);
		});

		it("keeps codemode active only when named beside a narrowed lazy MCP tool", async () => {
			const canon = extensionCanonicalName(LAZY_MCP_FIXTURE);
			const withBridge = await withEmptyAgentDir(() =>
				activeToolsFor({ extensions: ["*", LAZY_MCP_FIXTURE], extSelectors: [`ext:${canon}/mcp__lazy__lookup`, "ext:builtin:codemode"] }),
			);
			expect(withBridge).toContain("codemode");
			expect(registered).not.toContain("mcp__lazy__lookup");
			(globalThis as { __lazyMcpConnect?: () => void }).__lazyMcpConnect?.();
			expect(lastSession.getAllTools().map((t: { name: string }) => t.name)).toContain("mcp__lazy__lookup");
			expect(lastSession.getActiveToolNames()).toContain("codemode");
			expect(lastSession.getActiveToolNames()).not.toContain("tool_search");

			const withoutBridge = await withEmptyAgentDir(() =>
				activeToolsFor({ extensions: ["*", LAZY_MCP_FIXTURE], extSelectors: [`ext:${canon}/mcp__lazy__lookup`] }),
			);
			expect(withoutBridge).not.toContain("codemode");
		});
	});
});
