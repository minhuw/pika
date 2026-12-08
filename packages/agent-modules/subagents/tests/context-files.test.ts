import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgentDefinition, parseAgentFrontmatter } from "../src/agent-definitions.js";
import { serializeAgentFile } from "../src/agent-file-toggle.js";
import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { SESSION_LINK_CUSTOM_TYPE } from "../src/child-session-hooks.js";
import { loadBoundedContextFiles } from "../src/context-files.js";
import type { AgentConfig } from "../src/types.js";
import { registerFauxProvider } from "../test/helpers/pi-ai.js";
import * as fx from "../test/helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const HOOKS_KEY = Symbol.for("pi-extensions.child-session-hooks");
const BUILTINS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const temps = fx.createTempDirs("context-files-");
const allowedSubagents = ["recon", "worker", "analyst"];
const b1 = { name: "bounded", description: "bounded", modelVisible: false, extensions: true, skills: true, contextFiles: true };
const b2 = { isolation: "off" as const, allowedSubagents, requireToolUse: true, promptMode: "append" as const };
const BOUNDED: AgentConfig = { ...b1, ...b2, systemPrompt: "BOUNDED_INSTRUCTIONS" };
const PROBE_EXT = `export default (pi) => {
  const t = (name, exposure) => pi.registerTool({ name, label: name, description: name, ...(exposure ? { exposure } : {}), parameters: { type: "object", properties: {} }, async execute() { return { content: [] }; } });
  t("probe_tool"); t("mcp__probe__lookup", "codemode");
};`;

describe("context_files agent (real runner)", () => {
	let base: string;
	let repo: string;
	let cwd: string;
	let agentDir: string;
	let faux: ReturnType<typeof registerFauxProvider>;

	beforeEach(() => {
		base = temps.dir();
		repo = join(base, "repo");
		cwd = join(repo, ".worktrees", "t1", "pkg");
		mkdirSync(join(repo, ".git"), { recursive: true });
		fx.writeFiles(base, {
			"AGENTS.md": "ABOVE_REPO_CTX\n",
			"repo/AGENTS.md": "ROOT_CTX\n",
			"repo/.worktrees/t1/.git": `gitdir: ${join(repo, ".git", "worktrees", "t1")}\n`,
			"repo/.worktrees/t1/AGENTS.md": "WORKTREE_CTX\n",
			"repo/.worktrees/t1/pkg/CLAUDE.md": "PKG_CTX\n",
			"repo/.worktrees/t1/pkg/.pi/extensions/probe.js": PROBE_EXT,
		});
		agentDir = process.env.PI_CODING_AGENT_DIR!;
		writeFileSync(join(agentDir, "AGENTS.md"), "GLOBAL_CTX\n");
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
		registerAgents(new Map([["bounded", BOUNDED]]));
	});
	afterEach(() => {
		faux.unregister();
		delete (globalThis as Record<symbol, unknown>)[HOOKS_KEY];
		rmSync(join(agentDir, "AGENTS.md"), { force: true });
		temps.cleanup();
		registerAgents(new Map());
	});

	async function construct(type: string, extra: Record<string, unknown> = {}) {
		const model = faux.getModel();
		const noop = () => {};
		const r1 = { find: () => model, hasConfiguredAuth: () => true, isUsingOAuth: () => false };
		const r2 = { getApiKeyAndHeaders: async () => ({ apiKey: "faux", headers: {} }), registerProvider: noop, unregisterProvider: noop };
		const sm = { getSessionId: () => "parent-id", getSessionFile: () => "/parent.jsonl" };
		const c1 = { cwd, model, modelRegistry: fx.makeModelRegistry([model], { ...r1, ...r2 }), isProjectTrusted: () => true };
		const ctx: any = { ...c1, getSystemPrompt: () => "PARENT_PROMPT ROOT_CTX", sessionManager: sm };
		let session: any;
		try {
			const pi = { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as any;
			const nestedRuntime = { manager: {} as any, parentAgentId: "agent-1", depth: 1 };
			await runAgent(ctx, type, "go", { pi, model, nestedRuntime, onSessionCreated: (s) => void (session = s), ...extra });
		} catch {}
		expect(session).toBeDefined();
		return session;
	}

	async function piDefaultPreamble(): Promise<string> {
		const settingsManager = SettingsManager.inMemory();
		const flags = { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true };
		const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, ...flags });
		await resourceLoader.reload();
		const sessionManager = SessionManager.inMemory(cwd);
		const opts = { cwd, agentDir, model: faux.getModel(), settingsManager, resourceLoader, sessionManager };
		const { session } = await createAgentSession(opts);
		try {
			const end = session.systemPrompt.indexOf("\n\n<tools>");
			expect(end).toBeGreaterThan(0);
			return session.systemPrompt.slice(0, end);
		} finally {
			session.dispose();
		}
	}

	it("loads context files from its cwd up to the worktree root, plus the global file", () => {
		expect(loadBoundedContextFiles(cwd, agentDir).map((f) => f.content.trim())).toEqual(["GLOBAL_CTX", "WORKTREE_CTX", "PKG_CTX"]);
		expect(loadBoundedContextFiles(join(repo, ".worktrees"), agentDir).map((f) => f.content.trim())).toEqual(["GLOBAL_CTX", "ROOT_CTX"]);
	});

	it("gets Pi's own prompt with context files, all tools, allowlisted nested Agent, and session link", async () => {
		const hooks = ((globalThis as Record<symbol, unknown>)[HOOKS_KEY] ??= new Set()) as Set<unknown>;
		hooks.add({ name: "noop-hook", extensionFactory: () => {} });
		const origin = { id: 9, title: "title" };
		const session = await construct("bounded", {
			agentId: "agent-9",
			description: "#9 title",
			parentToolCallId: "call-9",
			linkData: { origin },
		});
		const prompt: string = session.systemPrompt;
		expect(prompt.startsWith(await piDefaultPreamble())).toBe(true);
		const mustHave = ["<tools>", "<rules>", "GLOBAL_CTX", "WORKTREE_CTX", "PKG_CTX", '<active_agent name="bounded"/>'];
		for (const s of mustHave) expect(prompt).toContain(s);
		for (const s of ["ROOT_CTX", "ABOVE_REPO_CTX", "PARENT_PROMPT"]) expect(prompt).not.toContain(s);
		expect(prompt.indexOf("BOUNDED_INSTRUCTIONS")).toBeGreaterThan(prompt.indexOf("</rules>"));

		const active: string[] = session.getActiveToolNames();
		const registered: string[] = session.getAllTools().map((t: any) => t.name);
		for (const name of [...BUILTINS, "probe_tool", "Agent", "get_subagent_result", "steer_subagent"]) expect(active).toContain(name);
		expect(registered).toContain("codemode");
		expect(registered).toContain("mcp__probe__lookup");
		const typeDesc = JSON.stringify(session.getAllTools().find((t: any) => t.name === "Agent").parameters);
		expect(typeDesc).toContain("Available: recon, worker, analyst.");
		expect(typeDesc).not.toMatch(/\bbounded\b/);

		const link = session.sessionManager.getEntries().find((e: any) => e.type === "custom" && e.customType === SESSION_LINK_CUSTOM_TYPE);
		const l1 = { kind: "subagent", parentSessionId: "parent-id", parentSessionFile: "/parent.jsonl", parentToolCallId: "call-9" };
		const l2 = { agentId: "agent-9", agentType: "bounded", description: "#9 title", origin };
		expect(link?.data).toEqual({ ...l1, ...l2 });
	});

	it("leaves context files off by default", async () => {
		const p1 = { name: "plain", description: "plain", extensions: false, skills: false };
		registerAgents(new Map([["plain", { ...p1, systemPrompt: "Plain.", promptMode: "append" } as AgentConfig]]));
		const prompt: string = (await construct("plain")).systemPrompt;
		expect(prompt).toContain("PARENT_PROMPT");
		expect(prompt).not.toContain("WORKTREE_CTX");
		expect(prompt).not.toContain("PKG_CTX");
	});
});

describe("model_visible / context_files frontmatter", () => {
	const parse = (text: string) => {
		const { frontmatter, body } = parseAgentFrontmatter<Record<string, unknown>>(text);
		return parseAgentDefinition(frontmatter, body, { filename: "a", sourcePath: "/a.md", source: "project" })!;
	};
	it("parses both values, leaves unset when absent, and round-trips through eject", () => {
		expect(parse("---\nmodel_visible: false\ncontext_files: true\n---\nx\n")).toMatchObject({ modelVisible: false, contextFiles: true });
		expect(parse("---\nmodel_visible: true\ncontext_files: false\n---\nx\n")).toMatchObject({ modelVisible: true, contextFiles: false });
		const unset = parse("---\ndescription: a\n---\nx\n");
		expect([unset.modelVisible, unset.contextFiles]).toEqual([undefined, undefined]);
		const text = serializeAgentFile(BOUNDED);
		expect(text).toContain("model_visible: false");
		expect(text).toContain("context_files: true");
		expect(parse(text)).toMatchObject({ modelVisible: false, contextFiles: true, promptMode: "append" });
	});
});
