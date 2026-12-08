import { beforeEach, describe, expect, it, vi } from "vitest";

const { createAgentSession, inMemory, loaders } = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	inMemory: vi.fn(),
	loaders: [] as any[],
}));

vi.mock("@earendil-works/pi-coding-agent", async () => {
	const actual = await vi.importActual<any>("@earendil-works/pi-coding-agent");
	return {
		...actual,
		createAgentSession,
		DefaultResourceLoader: class {
			reload = vi.fn(async () => {});
			constructor(public options: any) {
				loaders.push(this);
			}
		},
		SessionManager: { ...actual.SessionManager, inMemory },
	};
});

import { agentMentionReminder } from "../src/mention.js";
import { runMentionClone } from "../src/mention-clone.js";

const BRANCH = [
	{ type: "message", id: "e1", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
	{ type: "message", id: "e2", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } },
] as any[];

beforeEach(() => {
	createAgentSession.mockReset();
	inMemory.mockReset().mockReturnValue({ kind: "in-memory-session-manager" } as any);
	loaders.length = 0;
});

const mainCtx = (over: Record<string, unknown> = {}) =>
	({
		cwd: "/repo",
		model: { id: "main-model" },
		thinkingLevel: "high",
		modelRegistry: { runtime: { kind: "runtime" } },
		getSystemPrompt: vi.fn(() => "the live system prompt"),
		sessionManager: { getBranch: vi.fn(() => BRANCH) },
		...over,
	}) as any;

const agentTool = () =>
	({ name: "Agent", execute: vi.fn(async () => ({ content: [{ type: "text", text: "Agent ID: a1" }], details: {} })) }) as any;

// Mirrors Pi's tool visibility rule: `tools` (or [] when `noTools: "all"`) gates customTools too.
function visibleTools(o: any): any[] {
	const allowed = o.tools ?? (o.noTools === "all" ? [] : undefined);
	const allowedSet = allowed ? new Set<string>(allowed) : undefined;
	const excluded = new Set<string>(o.excludeTools ?? []);
	return (o.customTools ?? []).filter((t: any) => (!allowedSet || allowedSet.has(t.name)) && !excluded.has(t.name));
}

function cloneSession(turn?: (tool: any) => Promise<void> | void) {
	const session: any = { prompt: vi.fn(async () => {}), dispose: vi.fn() };
	createAgentSession.mockImplementation(async (o: any) => {
		const tools = visibleTools(o);
		session.prompt.mockImplementation(async () => {
			if (tools.length > 0) await turn?.(tools[0]);
		});
		session.createdWith = o;
		return { session };
	});
	return session;
}

const callsAgent =
	(params: Record<string, unknown> = { subagent_type: "recon", prompt: "go" }) =>
	async (tool: any) => {
		await tool.execute("clone-tool-call-1", params, undefined, undefined, { cwd: "/fork" });
	};

const opts = (over: Record<string, unknown> = {}) =>
	({ ctx: mainCtx(), type: "recon", message: "find the flaky test", agentTool: agentTool(), ...over }) as any;

describe("cloning the conversation", () => {
	it("carries in-memory branch, live system prompt, model/thinking/runtime, and Agent-only allowlist", async () => {
		const o = opts();
		const session = cloneSession(callsAgent());
		expect(await runMentionClone(o)).toEqual({ spawned: true });

		expect(inMemory).toHaveBeenCalledWith("/repo", undefined, BRANCH);
		expect(o.ctx.sessionManager.getBranch).toHaveBeenCalledWith();
		const built = createAgentSession.mock.calls[0][0];
		expect(built).toMatchObject({
			sessionManager: { kind: "in-memory-session-manager" },
			model: { id: "main-model" },
			thinkingLevel: "high",
			modelRuntime: { kind: "runtime" },
			tools: ["Agent"],
		});
		expect(built.noTools).toBeUndefined();
		expect(built.resourceLoader).toBe(loaders[0]);
		expect(loaders).toHaveLength(1);
		expect(loaders[0].reload).toHaveBeenCalled();
		expect(loaders[0].options.systemPromptOverride("from SYSTEM.md")).toBe("the live system prompt");
		expect(loaders[0].options).toMatchObject({ noContextFiles: true, noSkills: true, noExtensions: true });
		expect(loaders[0].options.appendSystemPromptOverride(["addendum"])).toEqual([]);
		expect(built.customTools).toHaveLength(1);
		expect(built.customTools[0].name).toBe("Agent");
		expect(visibleTools(built).map((t: any) => t.name)).toEqual(["Agent"]);
		expect(session.prompt).toHaveBeenCalledWith(`find the flaky test\n\n${agentMentionReminder("recon")}`);
	});

	it("omits thinkingLevel when absent and handles an empty initial branch", async () => {
		cloneSession(callsAgent());
		const o = opts({ ctx: mainCtx({ thinkingLevel: undefined, sessionManager: { getBranch: vi.fn(() => []) } }) });
		expect(await runMentionClone(o)).toEqual({ spawned: true });
		expect(createAgentSession.mock.calls[0][0]).not.toHaveProperty("thinkingLevel");
		expect(inMemory).toHaveBeenCalledWith("/repo", undefined, []);
		expect(loaders[0].options.systemPromptOverride(undefined)).toBe("the live system prompt");
	});
});

describe("attributing the spawn to the real session", () => {
	it("runs Agent with MAIN ctx, undefined toolCallId, forwarded params, and forced background", async () => {
		const tool = agentTool();
		const o = opts({ agentTool: tool });
		cloneSession(callsAgent({ subagent_type: "reviewer", prompt: "sketch the migration" }));
		await runMentionClone(o);
		expect(tool.execute).toHaveBeenCalledTimes(1);
		expect(tool.execute.mock.calls[0][0]).toBeUndefined();
		expect(tool.execute.mock.calls[0][1]).toEqual({ subagent_type: "reviewer", prompt: "sketch the migration", run_in_background: true });
		expect(tool.execute.mock.calls[0][4]).toBe(o.ctx);

		const tool2 = agentTool();
		cloneSession(callsAgent({ subagent_type: "recon", prompt: "go", run_in_background: false }));
		await runMentionClone(opts({ agentTool: tool2 }));
		expect(tool2.execute.mock.calls[0][1]).toMatchObject({ run_in_background: true });
	});

	it("refuses a second spawn from the same mention and tells the clone why", async () => {
		const tool = agentTool();
		const captured: any[] = [];
		cloneSession(async (t) => {
			await callsAgent()(t);
			captured.push(await t.execute("c2", { subagent_type: "recon", prompt: "again" }, undefined, undefined, {}));
		});
		expect(await runMentionClone(opts({ agentTool: tool }))).toEqual({ spawned: true });
		expect(tool.execute).toHaveBeenCalledTimes(1);
		expect(captured[0].isError).toBe(true);
		expect(captured[0].content[0].text).toContain("Already started an agent");
	});
});

describe("when the clone cannot deliver", () => {
	it("reports a turn that never called the tool", async () => {
		cloneSession();
		const res = await runMentionClone(opts());
		expect(res.spawned).toBe(false);
		expect(res.error).toContain("did not start it");
	});

	it("returns a thrown setup error rather than rejecting", async () => {
		createAgentSession.mockRejectedValue(new Error("no provider configured"));
		await expect(runMentionClone(opts())).resolves.toEqual({ spawned: false, error: "no provider configured" });
	});

	it("keeps a spawn that happened before a throw and always disposes the clone", async () => {
		const s1 = cloneSession(async (tool) => {
			await callsAgent()(tool);
			throw new Error("turn aborted");
		});
		expect(await runMentionClone(opts())).toEqual({ spawned: true, error: "turn aborted" });
		expect(s1.dispose).toHaveBeenCalled();

		const s2 = cloneSession(() => {
			throw new Error("turn aborted");
		});
		await runMentionClone(opts());
		expect(s2.dispose).toHaveBeenCalled();
	});
});
