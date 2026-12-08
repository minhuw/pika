import { existsSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent, type ToolActivity } from "../src/agent-runner.js";
import { registerAgents, setDefaultsDisabled } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";
import { createTempEnv, writeFiles } from "./helpers/suite-a-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const HOOKS_KEY = Symbol.for("pi-extensions.child-session-hooks");
const stubPi = () => ({ exec: async () => ({ code: 1, stdout: "", stderr: "" }) }) as unknown as ExtensionAPI;

const writeExtension = (cwd: string, relFile: string, body: string) => writeFiles(cwd, { [`.pi/extensions/${relFile}`]: body });

function writeToolExtension(cwd: string, dirOrFile: string, toolNames: string[], startedKey?: string): void {
	const relFile = dirOrFile.endsWith(".js") ? dirOrFile : join(dirOrFile, "index.js");
	const startHook = startedKey
		? `pi.on("session_start", () => { (globalThis.__startedExts ??= []).push(${JSON.stringify(startedKey)}); });`
		: "";
	writeExtension(
		cwd,
		relFile,
		`export default (pi) => { ${startHook} for (const name of ${JSON.stringify(toolNames)}) { pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: name + ":ok" }] }; } }); } };`,
	);
}

const writeSelfdrive = (cwd: string) =>
	writeExtension(
		cwd,
		"selfdrive/index.js",
		`export default (pi) => { pi.on("session_start", () => { (globalThis.__startedExts ??= []).push("selfdrive"); }); pi.on("tool_call", (e) => { (globalThis.__selfdriveCalls ??= []).push(e.toolName); }); };`,
	);

const writeMcpConfig = (dir: string): string => {
	const marker = join(dir, "mcp-server-started");
	writeFiles(dir, { ".pi/mcp.json": JSON.stringify({ mcpServers: { probe: { command: "/bin/sh", args: ["-c", `touch '${marker}'`] } } }) });
	return marker;
};

async function started(marker: string): Promise<boolean> {
	for (let i = 0; i < 20 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 40));
	return existsSync(marker);
}

function registerSimpleTools(pi: ExtensionAPI, names: string[], suffix = "ok") {
	for (const name of names) {
		pi.registerTool({
			name,
			label: name,
			description: name,
			parameters: { type: "object", properties: {} } as any,
			async execute() {
				return { content: [{ type: "text", text: `${name}:${suffix}` }], details: {} };
			},
		});
	}
}

describe("default recon and worker extension/MCP scoping (real pi runtime)", () => {
	let env: ReturnType<typeof createTempEnv>;
	let prevAgentDir: string | undefined;
	let faux: ReturnType<typeof registerFauxProvider>;
	const openSessions: Array<{ dispose(): void }> = [];

	const clearGlobals = () => {
		delete (globalThis as Record<string, unknown>).__startedExts;
		delete (globalThis as Record<string, unknown>).__selfdriveCalls;
		delete (globalThis as Record<symbol, unknown>)[HOOKS_KEY];
	};

	const addHook = (name: string, extensionFactory: (pi: ExtensionAPI) => void) => {
		const hooks = ((globalThis as Record<symbol, unknown>)[HOOKS_KEY] ??= new Set()) as Set<unknown>;
		hooks.add({ name, extensionFactory });
	};

	beforeEach(() => {
		env = createTempEnv("subagents-default-scope-cwd-");
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = env.makeExtraDir("subagents-default-scope-agent-");
		clearGlobals();
		setDefaultsDisabled(false);
		registerAgents(new Map());
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	});

	afterEach(() => {
		for (const session of openSessions.splice(0)) {
			try {
				session.dispose();
			} catch {}
		}
		faux.unregister();
		clearGlobals();
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		env.restore();
	});

	async function runScoped(type: string, prompt: string) {
		const model = faux.getModel();
		const backend = fauxModelBackend(model);
		const modelRegistry = Object.assign(backend.modelRegistry, { runtime: backend.modelRuntime });
		const ctx: any = { cwd: env.dir, getSystemPrompt: () => "PARENT", isProjectTrusted: () => true, model, modelRegistry };
		const activities: ToolActivity[] = [];
		let activeTools: string[] = [];
		let registeredTools: string[] = [];
		const result = await runAgent(ctx, type, prompt, {
			pi: stubPi(),
			model,
			onToolActivity: (a) => activities.push(a),
			onSessionCreated: (s) => {
				openSessions.push(s);
				activeTools = s.getActiveToolNames();
				registeredTools = s.getAllTools().map((t) => t.name);
			},
		});
		return { result, activities, activeTools, registeredTools };
	}

	it.skipIf(process.platform === "win32")(
		"runs default recon cleanly without fff/selfdrive, emits zero extension errors, and skips builtin:mcp",
		async () => {
			const mcpMarker = writeMcpConfig(env.dir);
			writeFiles(env.dir, { "sample.txt": "hello\n" });
			faux.setResponses([fauxAssistantMessage(fauxToolCall("ls", {})), fauxAssistantMessage(fauxText("recon minimal done"))]);

			const { result, activities, activeTools, registeredTools } = await runScoped("recon", "Inspect directory");
			expect(result.failure).toBeUndefined();
			expect(result.responseText).toBe("recon minimal done");
			expect(activeTools).toEqual(["read", "bash", "grep", "find", "ls"]);
			expect(registeredTools).not.toContain("codemode");
			expect(registeredTools).not.toContain("tool_search");
			expect(activities.filter((a) => a.toolName.startsWith("extension-error:") || a.toolName.startsWith("tools-error:"))).toEqual([]);
			expect(await started(mcpMarker)).toBe(false);
		},
	);

	it("loads fff + selfdrive in recon, skips top-level extensions and pi-fff, and runs child-session hooks without exposing hook tools", async () => {
		writeToolExtension(env.dir, "fff", ["fffind", "ffgrep"], "fff");
		writeSelfdrive(env.dir);
		writeToolExtension(env.dir, "herder", ["herder_run"], "herder");
		writeToolExtension(env.dir, "pika", ["recall_search", "memory_read"], "pika");
		writeToolExtension(env.dir, "pi-fff.js", ["legacy_fff"], "pi-fff");

		let hookSessionStarts = 0;
		const hookToolCalls: string[] = [];
		addHook("workspace", (pi) => {
			pi.on("session_start", () => {
				hookSessionStarts++;
			});
			pi.on("tool_call", (e) => {
				hookToolCalls.push(e.toolName);
			});
			registerSimpleTools(pi, ["workspace"]);
		});

		faux.setResponses([fauxAssistantMessage(fauxToolCall("fffind", {})), fauxAssistantMessage(fauxText("recon fff done"))]);
		const { result, activities, activeTools, registeredTools } = await runScoped("recon", "Search repository");
		const blockedWorkspaceCall = await result.session.agent.beforeToolCall?.(
			{ toolCall: { id: "tc-ws", name: "workspace", arguments: {} } } as any,
			undefined,
		);

		expect(result.failure).toBeUndefined();
		expect(result.responseText).toBe("recon fff done");
		expect(activeTools).toEqual(expect.arrayContaining(["read", "bash", "grep", "find", "ls", "fffind", "ffgrep"]));
		for (const t of ["workspace", "herder_run", "recall_search", "memory_read", "legacy_fff"]) expect(activeTools).not.toContain(t);
		for (const t of ["herder_run", "recall_search", "legacy_fff"]) expect(registeredTools).not.toContain(t);
		expect((((globalThis as Record<string, unknown>).__startedExts as string[] | undefined) ?? []).sort()).toEqual(["fff", "selfdrive"]);
		expect((globalThis as Record<string, unknown>).__selfdriveCalls).toEqual(["fffind"]);
		expect(hookSessionStarts).toBe(1);
		expect(hookToolCalls).toEqual(["fffind"]);
		expect(blockedWorkspaceCall).toMatchObject({ block: true });
		expect(activities.filter((a) => a.toolName.startsWith("extension-error:"))).toEqual([]);
	});

	it.skipIf(process.platform === "win32")(
		"excludes pi-fff and top-level host extensions in worker while keeping fff, agents-md, codemode, tool_search, builtin:mcp, and child hooks",
		async () => {
			const mcpMarker = writeMcpConfig(env.dir);
			writeToolExtension(env.dir, "fff", ["fffind", "ffgrep"], "fff");
			writeToolExtension(env.dir, "agents-md", ["agents_md_lint"], "agents-md");
			writeSelfdrive(env.dir);

			const excluded: Array<[string, string]> = [
				["pi-fff.js", "legacy_fff"],
				["statusline-footer", "statusline_probe"],
				["orca-bridge", "orca_probe"],
				["spokesman", "spokesman_probe"],
				["delegation", "delegation_probe"],
				["molt", "molt_probe"],
				["language", "language_probe"],
				["autoresearch", "autoresearch_measure"],
				["herder", "herder_run"],
				["council", "council"],
				["goal", "goal_update"],
				["pika", "recall_search"],
			];
			for (const [extName, toolName] of excluded) writeToolExtension(env.dir, extName, [toolName], extName.replace(/\.js$/, ""));

			let pikaChildHookStarts = 0;
			addHook("pika-child-session", (pi) => {
				pi.on("session_start", () => {
					pikaChildHookStarts++;
				});
			});

			faux.setResponses([fauxAssistantMessage(fauxToolCall("agents_md_lint", {})), fauxAssistantMessage(fauxText("worker done"))]);
			const { result, activities, activeTools, registeredTools } = await runScoped("worker", "Lint context files");

			expect(result.failure).toBeUndefined();
			expect(result.responseText).toBe("worker done");
			expect(activeTools).toEqual(
				expect.arrayContaining(["read", "bash", "edit", "write", "grep", "find", "ls", "fffind", "ffgrep", "agents_md_lint", "codemode"]),
			);
			expect(registeredTools).toEqual(expect.arrayContaining(["codemode", "tool_search"]));
			expect(await started(mcpMarker)).toBe(true);
			for (const [, toolName] of excluded) {
				expect(activeTools).not.toContain(toolName);
				expect(registeredTools).not.toContain(toolName);
			}
			expect((((globalThis as Record<string, unknown>).__startedExts as string[] | undefined) ?? []).sort()).toEqual([
				"agents-md",
				"fff",
				"selfdrive",
			]);
			expect((globalThis as Record<string, unknown>).__selfdriveCalls).toEqual(["agents_md_lint"]);
			expect(pikaChildHookStarts).toBe(1);
			expect(activities.filter((a) => a.toolName.startsWith("extension-error:"))).toEqual([]);
		},
	);

	it("warns on missing extensions and ext: selectors for custom/ejected non-default agents", async () => {
		env.writeAgent(
			"recon",
			"---\ndescription: custom recon override\ntools: read, ext:missing-ext\nextensions: missing-ext\n---\nInspect.",
		);
		registerAgents(loadCustomAgents(env.dir));
		writeFiles(env.dir, { "note.txt": "ok\n" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: join(env.dir, "note.txt") })),
			fauxAssistantMessage(fauxText("custom done")),
		]);

		const { result, activities } = await runScoped("recon", "Read note");
		expect(result.responseText).toBe("custom done");
		expect(activities.map((a) => a.toolName).filter((n) => n.startsWith("extension-error:"))).toEqual([
			'extension-error:extension "missing-ext" requested by agent "recon" was not loaded',
			'extension-error:ext:missing-ext referenced by agent "recon" but extension "missing-ext" is not loaded (check extensions:/exclude_extensions:)',
		]);
	});

	it("admits hook-only fff tools in recon and blocks unadmitted hook tools in allowlisted agents", async () => {
		writeToolExtension(env.dir, "agents-md", ["agents_md_lint"], "agents-md");
		env.writeAgent("docs-linter", "---\ndescription: lint context files only\ntools: read\nextensions: agents-md\n---\nLint.");
		registerAgents(loadCustomAgents(env.dir));

		addHook("fff", (pi) => registerSimpleTools(pi, ["fffind", "ffgrep"], "hook-ok"));
		addHook("workspace", (pi) => registerSimpleTools(pi, ["workspace"]));
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("fffind", {})),
			fauxAssistantMessage(fauxText("recon hook-only done")),
			fauxAssistantMessage(fauxToolCall("agents_md_lint", {})),
			fauxAssistantMessage(fauxText("linter done")),
		]);

		const recon = await runScoped("recon", "Find files");
		expect(recon.result.failure).toBeUndefined();
		expect(recon.activeTools).toEqual(expect.arrayContaining(["fffind", "ffgrep"]));
		expect(recon.activeTools).not.toContain("workspace");

		const linter = await runScoped("docs-linter", "Lint");
		expect(linter.result.failure).toBeUndefined();
		expect(linter.activeTools).toEqual(["read", "agents_md_lint"]);
		expect(
			await linter.result.session.agent.beforeToolCall?.({ toolCall: { id: "tc-fff", name: "fffind", arguments: {} } } as any, undefined),
		).toMatchObject({
			block: true,
		});
	});
});
