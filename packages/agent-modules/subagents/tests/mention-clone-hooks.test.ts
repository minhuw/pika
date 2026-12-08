import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMentionClone } from "../src/mention-clone.js";
import { fauxModelBackend } from "../test/helpers/faux-model-backend.js";
import { registerFauxProvider } from "../test/helpers/pi-ai.js";
import * as fx from "../test/helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const HOOKS_KEY = Symbol.for("pi-extensions.child-session-hooks");
const LINK_TYPE = "pi-extensions.session-link";
const temps = fx.createTempDirs("subagents-clone-hooks-");

function registerHook() {
	const seen = { factoryRuns: 0, started: [] as Array<{ sessionId: string; sessionFile?: string }>, modelCalls: 0, shutdowns: 0 };
	const hooks = ((globalThis as Record<symbol, unknown>)[HOOKS_KEY] ??= new Set()) as Set<unknown>;
	hooks.add({
		name: "test-hook",
		extensionFactory: (pi: ExtensionAPI) => {
			seen.factoryRuns++;
			pi.on("session_start", (_e, c) => {
				seen.started.push({ sessionId: c.sessionManager.getSessionId(), sessionFile: c.sessionManager.getSessionFile() });
			});
			pi.on("context", () => void seen.modelCalls++);
			pi.on("session_shutdown", () => void seen.shutdowns++);
		},
	});
	return seen;
}

describe("mention clone and child-session hooks (real pi, faux model)", () => {
	let cwd: string;
	let sessionsDir: string;
	let faux: ReturnType<typeof registerFauxProvider>;
	let restoreEnv: () => void;

	beforeEach(() => {
		restoreEnv = fx.saveEnv(["PI_CODING_AGENT_SESSION_DIR"]);
		cwd = temps.dir();
		sessionsDir = join(cwd, "child-sessions");
		process.env.PI_CODING_AGENT_SESSION_DIR = sessionsDir;
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	});
	afterEach(() => {
		faux.unregister();
		delete (globalThis as Record<symbol, unknown>)[HOOKS_KEY];
		restoreEnv();
		temps.cleanup();
	});

	function parentContext() {
		const model = faux.getModel();
		const backend = fauxModelBackend(model);
		const parent = SessionManager.create(cwd, join(cwd, "parent-sessions"));
		parent.appendSessionInfo("parent title");
		parent.appendMessage({ role: "user", content: "PARENT-HISTORY question", timestamp: 1 });
		const answer = parent.appendMessage(fauxAssistantMessage("PARENT-HISTORY answer"));
		parent.appendMessage({ role: "user", content: "abandoned branch", timestamp: 2 });
		parent.branch(answer);
		parent.appendCustomEntry("test.marker", { kept: true });
		parent.appendMessage({ role: "user", content: "PARENT-HISTORY follow-up", timestamp: 3 });
		const modelRegistry = { ...backend.modelRegistry, runtime: backend.modelRuntime };
		const ctx: any = {
			cwd,
			model,
			getSystemPrompt: () => "PARENT-PROMPT",
			modelRegistry,
			sessionManager: parent,
			isProjectTrusted: () => true,
		};
		return { parent, ctx };
	}

	const agentTool = () => {
		const parameters = Type.Object({ subagent_type: Type.String(), prompt: Type.String() });
		const execute = vi.fn(async () => ({ content: [{ type: "text", text: "Agent ID: a1" }], details: undefined }));
		return { name: "Agent", description: "Launch an agent.", parameters, execute } as any;
	};

	function scriptSpawn() {
		const contexts: Context[] = [];
		faux.setResponses([
			(c: Context) => (contexts.push(c), fauxAssistantMessage(fauxToolCall("Agent", { subagent_type: "recon", prompt: "go" }))),
			fauxAssistantMessage("done"),
		]);
		return contexts;
	}

	it("loads the hook and persists the clone as a linked child session", async () => {
		const hook = registerHook();
		const { parent, ctx } = parentContext();
		const contexts = scriptSpawn();

		expect(await runMentionClone({ ctx, type: "recon", message: "find the flaky test", agentTool: agentTool() })).toEqual({
			spawned: true,
		});
		expect([hook.factoryRuns, hook.started.length, hook.shutdowns]).toEqual([1, 1, 1]);
		expect(hook.modelCalls).toBeGreaterThanOrEqual(1);

		const cloneFile = hook.started[0].sessionFile!;
		expect(readdirSync(sessionsDir).map((name) => join(sessionsDir, name))).toEqual([cloneFile]);
		const lines = readFileSync(cloneFile, "utf-8").split("\n");
		expect(lines.pop()).toBe("");
		const entries = lines.map((line) => JSON.parse(line));
		expect(entries[0]).toMatchObject({ type: "session", id: hook.started[0].sessionId, cwd, parentSession: parent.getSessionFile() });

		const branch = parent.getBranch();
		expect(lines.slice(1, 1 + branch.length)).toEqual(branch.map((e) => JSON.stringify(e)));
		expect(lines.join("\n")).not.toContain("abandoned branch");

		const rest = entries.slice(1 + branch.length);
		const linkIdx = rest.findIndex((e) => e.type === "custom" && e.customType === LINK_TYPE);
		const promptIdx = rest.findIndex((e) => e.type === "message" && e.message.role === "user");
		expect(linkIdx).toBe(0);
		expect(rest[0].parentId).toBe(branch.at(-1)!.id);
		expect(promptIdx).toBeGreaterThan(linkIdx);
		const l1 = { kind: "subagent", parentSessionId: parent.getSessionId(), parentSessionFile: parent.getSessionFile() };
		expect(rest[linkIdx].data).toEqual({ ...l1, agentType: "recon", description: "@mention clone" });

		const reopened = SessionManager.open(cloneFile);
		expect(reopened.getSessionId()).toBe(hook.started[0].sessionId);
		expect(reopened.getBranch().map((e) => e.id)).toEqual(entries.slice(1).map((e) => e.id));
		expect(reopened.getSessionName()).toBe("@recon mention clone");

		const sent = JSON.stringify(contexts[0].messages);
		expect(sent).toContain("PARENT-HISTORY question");
		expect(sent).toContain("PARENT-HISTORY follow-up");
		expect(sent).not.toContain("abandoned branch");
	});

	it("stays in memory and loads nothing without hooks", async () => {
		const { ctx } = parentContext();
		scriptSpawn();
		expect(await runMentionClone({ ctx, type: "recon", message: "find the flaky test", agentTool: agentTool() })).toEqual({
			spawned: true,
		});
		expect(() => readdirSync(sessionsDir)).toThrow();
	});
});
