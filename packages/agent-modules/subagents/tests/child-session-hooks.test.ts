import { readFileSync } from "node:fs";
import { type Context, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import type { AgentRecord } from "../src/types.js";
import { agentCall, type FauxReply, type PrintModeRun, runPrintMode, toolResultsNamed } from "../test/helpers/print-mode-runner.js";
import * as fx from "../test/helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const HOOKS_KEY = Symbol.for("pi-extensions.child-session-hooks");
const LINK_TYPE = "pi-extensions.session-link";
const temps = fx.createTempDirs("hooks-");

type ChildSighting = { sessionId: string; sessionFile?: string; link?: Record<string, unknown> };
function registerHook() {
	const seen = { factoryRuns: 0, children: [] as ChildSighting[] };
	const hooks = ((globalThis as Record<symbol, unknown>)[HOOKS_KEY] ??= new Set()) as Set<unknown>;
	hooks.add({
		name: "test-hook",
		extensionFactory: (pi: ExtensionAPI) => {
			seen.factoryRuns++;
			pi.on("session_start", (_e, c) => {
				const link = c.sessionManager.getEntries().find((e) => e.type === "custom" && e.customType === LINK_TYPE);
				const data = link?.type === "custom" ? (link.data as Record<string, unknown>) : undefined;
				seen.children.push({ sessionId: c.sessionManager.getSessionId(), sessionFile: c.sessionManager.getSessionFile(), link: data });
			});
		},
	});
	return seen;
}

const readSession = (f: string) =>
	readFileSync(f, "utf-8")
		.trim()
		.split("\n")
		.map((l) => JSON.parse(l) as Record<string, unknown>);
const hasTool = (c: Context, name: string) =>
	c.messages.some((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === name);
const writeAgent = (cwd: string, name: string, fm: string) =>
	fx.writeAgentFile(cwd, name, `---\ndescription: ${name}\ntools: read\n${fm}---\nDo the work.\n`);
const getRecord = (r: PrintModeRun, id: unknown) =>
	typeof id === "string" ? (r.manager?.getRecord(id) as AgentRecord | undefined) : undefined;
const linkObj = (parentSessionId: string, parentToolCallId: string, extra: Record<string, unknown>) => ({
	kind: "subagent",
	parentSessionId,
	parentToolCallId,
	agentId: expect.any(String),
	...extra,
});

describe("child-session hooks (real pi, faux model)", () => {
	let run: PrintModeRun | undefined;
	afterEach(async () => {
		await run?.dispose();
		run = undefined;
		delete (globalThis as Record<symbol, unknown>)[HOOKS_KEY];
		temps.cleanup();
	});

	it("loads the hook into children in every extension mode", async () => {
		const seen = registerHook();
		const cwd = temps.dir("hooks-modes-");
		const m1 = { "mode-all": "extensions: true\n", "mode-allowlist": "extensions: not-installed\n" };
		const modes = { ...m1, "mode-none": "extensions: false\n", "mode-isolated": "isolated: true\n" };
		for (const [name, fm] of Object.entries(modes)) writeAgent(cwd, name, fm);
		const respond = (c: Context): FauxReply => {
			if (!getCurrentTools(c.messages).some((t) => t.name === "Agent")) return "child done";
			if (hasTool(c, "Agent")) return "parent done";
			return Object.keys(modes).map((n, i) => agentCall({ subagent_type: n, description: n, prompt: `Run ${n}.` }, { id: `call-${i}` }));
		};
		const beforeRun = () => registerAgents(loadCustomAgents(cwd));
		run = await runPrintMode({ prompt: "Spawn every mode.", cwd, live: false, beforeRun, respond });
		expect(seen.factoryRuns).toBe(4);
		expect(seen.children.map((c) => c.link?.agentType).sort()).toEqual(Object.keys(modes).sort());
	});

	it("persists top-level and nested persist_session: false children with parent headers and links", async () => {
		const seen = registerHook();
		const cwd = temps.dir("hooks-nested-");
		writeAgent(cwd, "orchestrator", "extensions: false\npersist_session: false\nallowed_subagents: worker\n");
		writeAgent(cwd, "worker", "extensions: false\npersist_session: false\n");
		const sessionManager = SessionManager.create(cwd, temps.dir("hooks-parent-sessions-"));
		const respond = (c: Context): FauxReply => {
			const text = fx.firstUserText(c);
			if (text.includes("Do the leaf work")) return "leaf done";
			if (text.includes("Delegate this downward")) {
				const leaf = agentCall({ subagent_type: "worker", description: "leaf work", prompt: "Do the leaf work." }, { id: "call-nested" });
				return hasTool(c, "Agent") ? "orchestrator done" : leaf;
			}
			const topArgs = {
				subagent_type: "orchestrator",
				description: "delegate",
				prompt: "Delegate this downward.",
				run_in_background: false,
			};
			return hasTool(c, "Agent") ? "parent done" : agentCall(topArgs, { id: "call-top" });
		};
		const beforeRun = () => registerAgents(loadCustomAgents(cwd));
		run = await runPrintMode({ prompt: "Delegate the work.", cwd, live: false, sessionManager, beforeRun, respond });

		const orch = seen.children.find((c) => c.link?.agentType === "orchestrator");
		const worker = seen.children.find((c) => c.link?.agentType === "worker");
		expect(orch?.sessionFile).toBeDefined();
		expect(worker?.sessionFile).toBeDefined();
		const parentFile = sessionManager.getSessionFile();
		const [orchEntries, workerEntries] = [readSession(orch!.sessionFile!), readSession(worker!.sessionFile!)];
		expect(orchEntries[0]).toMatchObject({ type: "session", id: orch!.sessionId, parentSession: parentFile });
		expect(workerEntries[0]).toMatchObject({ type: "session", id: worker!.sessionId, parentSession: orch!.sessionFile });

		const orchId = orch!.link!.agentId;
		const oExtra = { parentSessionFile: parentFile, agentType: "orchestrator", description: "delegate" };
		expect(orch!.link).toEqual(linkObj(sessionManager.getSessionId(), "call-top", oExtra));
		const wExtra = { parentSessionFile: orch!.sessionFile, parentAgentId: orchId, agentType: "worker", description: "leaf work" };
		expect(worker!.link).toEqual(linkObj(orch!.sessionId, "call-nested", wExtra));
		for (const entries of [orchEntries, workerEntries]) {
			const linkIdx = entries.findIndex((e) => e.type === "custom" && e.customType === LINK_TYPE);
			const promptIdx = entries.findIndex((e) => e.type === "message");
			expect(linkIdx).toBeGreaterThan(0);
			expect(linkIdx).toBeLessThan(promptIdx);
		}

		const records = run.parentSession.sessionManager.getEntries().filter((e) => e.type === "custom" && e.customType === "subagents:record");
		expect(records).toHaveLength(1);
		const data = records[0]?.type === "custom" ? records[0].data : undefined;
		expect(data).not.toHaveProperty("parentAgentId");
		expect(data).not.toHaveProperty("workflowId");
		const orchRec = getRecord(run, orchId);
		expect(orchRec?.outputFile).toEqual(expect.any(String));
		const recBase = { id: orchId, type: "orchestrator", sessionId: orch!.sessionId, sessionFile: orch!.sessionFile };
		expect(data).toMatchObject({ ...recBase, outputFile: orchRec!.outputFile, toolCallId: "call-top" });
	});

	it("links workflow children to the workflow call and run", async () => {
		const seen = registerHook();
		const cwd = temps.dir("hooks-workflow-");
		fx.writeSubagentsSettings(cwd, { workflowsEnabled: true });
		const script =
			'export const meta = { name: "hooks-wf", description: "one agent" };\nreturn await agent("WF-TASK-MARKER", { label: "wf child" });';
		const respond = (c: Context) => {
			if (!getCurrentTools(c.messages).some((t) => t.name === "SubagentWorkflow")) return fauxText("child done");
			const wfCall = fauxToolCall("SubagentWorkflow", { script }, { id: "wf-call-1" });
			return hasTool(c, "SubagentWorkflow") ? fauxText("workflow launched") : wfCall;
		};
		run = await runPrintMode({ prompt: "run the workflow", cwd, live: false, respond });
		expect(await fx.waitFor(() => seen.children.length > 0)).toBe(true);
		await run.manager?.waitForAll();
		const taskId = /Task ID: (\S+)/.exec(toolResultsNamed(run.parentSession, "SubagentWorkflow")[0] ?? "")?.[1];
		expect(taskId).toBeDefined();
		const child = seen.children[0];
		const wfExtra = { workflowId: taskId, agentType: expect.any(String), description: "wf child" };
		expect(child.link).toEqual(linkObj(run.parentSession.sessionManager.getSessionId(), "wf-call-1", wfExtra));
		expect(getRecord(run, child.link!.agentId)?.workflowId).toBe(taskId);
		expect(child.sessionFile).toBeDefined();
	});
});
