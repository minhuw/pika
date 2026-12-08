import { type Context, fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });

const { sessions } = vi.hoisted(() => ({ sessions: [] as any[] }));

vi.mock("@earendil-works/pi-coding-agent", async () => {
	const actual = await vi.importActual<any>("@earendil-works/pi-coding-agent");
	return {
		...actual,
		createAgentSession: async (opts: any) => {
			const created = await actual.createAgentSession(opts);
			sessions.push(created.session);
			return created;
		},
	};
});

import { runMentionClone } from "../../src/mention-clone.js";
import { fauxModelBackend } from "../helpers/faux-model-backend.js";
import { registerFauxProvider } from "../helpers/pi-ai.js";
import { createTempDirs } from "../helpers/suite-b-fixtures.js";

describe("mention clone tool reachability against real pi-mono", () => {
	const tmp = createTempDirs("subagents-mention-clone-");
	let cwd: string;
	let faux: ReturnType<typeof registerFauxProvider>;

	beforeEach(() => {
		sessions.length = 0;
		cwd = tmp.dir();
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	});
	afterEach(() => {
		faux.unregister();
		tmp.cleanup();
	});

	function makeCtx(sessionManager: unknown, systemPrompt: string) {
		const model = faux.getModel();
		const { modelRegistry, modelRuntime } = fauxModelBackend(model);
		const reg = { ...modelRegistry, runtime: modelRuntime };
		return { cwd, model, getSystemPrompt: () => systemPrompt, modelRegistry: reg, sessionManager } as any;
	}

	it("the clone's Agent tool is live on the real session, and it is the only one", async () => {
		const agentTool = { name: "Agent", execute: vi.fn() } as any;
		await runMentionClone({ ctx: makeCtx({ getBranch: () => [] }, "PARENT"), type: "recon", message: "go", agentTool });
		expect(sessions).toHaveLength(1);
		expect(sessions[0].getActiveToolNames()).toEqual(["Agent"]);
	});

	it("the clone's request carries the parent's conversation and system prompt, and it spawns", async () => {
		const parent = SessionManager.inMemory(cwd);
		const toolsAdded = [{ name: "read", description: "Read a file.", parameters: Type.Object({ path: Type.String() }) }];
		parent.appendMessage({ role: "system", content: "", sections: { preamble: "STALE-PARENT-PROMPT" }, toolsAdded, timestamp: 0 } as never);
		parent.appendMessage({ role: "user", content: "PARENT-HISTORY question", timestamp: 1 });
		parent.appendMessage(fauxAssistantMessage("PARENT-HISTORY answer"));

		let seen: Context | undefined;
		faux.setResponses([
			(context: Context) => {
				seen = context;
				return fauxAssistantMessage(fauxToolCall("Agent", { subagent_type: "recon", prompt: "go" }));
			},
			fauxAssistantMessage("done"),
		]);
		const agentTool = {
			name: "Agent",
			description: "Launch an agent.",
			parameters: Type.Object({ subagent_type: Type.String(), prompt: Type.String() }),
			execute: vi.fn(async () => ({ content: [{ type: "text", text: "Agent ID: a1" }], details: undefined })),
		} as any;

		const result = await runMentionClone({ ctx: makeCtx(parent, "PARENT-PROMPT"), type: "recon", message: "go", agentTool });

		expect(result).toEqual({ spawned: true });
		expect(seen).toBeDefined();
		const text = JSON.stringify(seen!.messages.filter((m) => m.role !== "system"));
		expect(text).toContain("PARENT-HISTORY question");
		expect(text).toContain("PARENT-HISTORY answer");
		expect(getCurrentSystemPrompt(seen!.messages)).toContain("PARENT-PROMPT");
		expect(JSON.stringify(seen!.messages)).toContain("STALE-PARENT-PROMPT");
		expect(getCurrentSystemPrompt(seen!.messages)).not.toContain("STALE-PARENT-PROMPT");
		expect(getCurrentTools(seen!.messages).map((t) => t.name)).toEqual(["Agent"]);
	});
});
