import { readFileSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextManager } from "./helpers/manager-probe.js";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn(), resumeAgent: vi.fn() }));

import { getAgentConversation, resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { getRecordConversation, getRecordMessages, openViewerSession } from "../src/session-transcript.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import * as fx from "./helpers/suite-b-fixtures.js";

const temps = fx.createTempDirs("pi-session-reopen-resume-");
const FINAL_TEXT = "It exports the default subagents extension factory.";
let tempDir: string;
let hermetic: fx.Hermetic | undefined;
let booted: Map<string, any> | undefined;

beforeEach(() => {
	tempDir = temps.dir();
	vi.mocked(runAgent).mockReset();
	vi.mocked(resumeAgent).mockReset();
});
afterEach(async () => {
	await booted?.get("session_shutdown")?.();
	fx.clearSubagentGlobals();
	booted = undefined;
	hermetic?.restore();
	hermetic = undefined;
	temps.cleanup();
});

function writeRealSessionFile(dir: string) {
	const sm = SessionManager.create(dir, dir);
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const meta = { role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-6" };
	const asst = (content: unknown, input: number, output: number, stopReason: string, timestamp: number) => {
		const usage = { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: zero };
		return { ...meta, content, usage, stopReason, timestamp } as any;
	};
	sm.appendMessage({ role: "user", content: "Inspect src/index.ts and summarize exports", timestamp: 1000 } as any);
	const call = { type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/index.ts" } };
	sm.appendMessage(asst([{ type: "text", text: "Reading the file first." }, call], 10, 10, "toolUse", 1001));
	const tRes = { role: "toolResult", toolCallId: "call-1", toolName: "read", isError: false, timestamp: 1002 };
	const tContent = [{ type: "text", text: "export default function subagentsExtension(pi) { /* ... */ }" }];
	sm.appendMessage({ ...tRes, content: tContent } as any);
	sm.appendMessage(asst([{ type: "text", text: FINAL_TEXT }], 20, 15, "stop", 1003));
	return { sessionFile: sm.getSessionFile()!, messages: sm.buildSessionContext().messages };
}

describe("session-transcript on-demand reader", () => {
	it("reads/formats messages identically to getAgentConversation and provides a read-only viewer session", () => {
		const { sessionFile, messages } = writeRealSessionFile(tempDir);
		const live = getAgentConversation({ messages } as any);
		const rec = { session: undefined, sessionFile };
		expect(getRecordMessages(rec)).toEqual(messages);
		expect(getRecordConversation(rec)).toBe(live);
		const parts = [
			"[User]: Inspect src/index.ts and summarize exports",
			"[Assistant]: Reading the file first.",
			"Tool: read",
			"[Tool Result (read)]: export default function subagentsExtension",
			`[Assistant]: ${FINAL_TEXT}`,
		];
		for (const s of parts) expect(live).toContain(s);
		const usage = { input: 30, output: 25, cacheWrite: 0, cost: 0 };
		const r1 = { id: "done-1", type: "recon", description: "Summarize exports", toolUses: 1, turnCount: 2, contextPercent: 42 };
		const r2 = { messageCount: 4, responseText: FINAL_TEXT, result: FINAL_TEXT, startedAt: Date.now() - 1000, completedAt: Date.now() };
		const viewer = openViewerSession(
			fx.makeAgentRecord({ ...r1, ...r2, session: undefined, sessionFile, activeTools: [], lifetimeUsage: usage, ownUsage: usage }),
		);
		expect(viewer?.messages).toHaveLength(4);
	});
});

describe("extension end-to-end wiring with immediate session teardown", () => {
	it("preserves verbose conversation, contextPercent, output-file anchoring, Agent({ resume }), @handle, and workflow resume", async () => {
		hermetic = fx.hermeticDir({ settings: { schedulingEnabled: false, outputTranscript: true, defaultJoinMode: "async" } });
		const { sessionFile, messages } = writeRealSessionFile(tempDir);
		const { pi, tools, lifecycle } = fx.makePi();
		const getManager = nextManager();
		subagentsExtension(pi);
		booted = lifecycle;
		const manager = getManager()!;
		const context = fx.ctx();

		const makeSession = (over: Record<string, unknown> = {}) => {
			const stats = () => ({ tokens: { input: 30, output: 25, cacheWrite: 0 }, contextUsage: { percent: 33.6 } });
			const runner = { hasHandlers: vi.fn((ev: string) => ev === "session_shutdown"), emit: vi.fn(async () => {}) };
			const sm = { getSessionFile: () => sessionFile };
			const s1 = { dispose: vi.fn(), steer: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}), sessionId: "s-child-1", messages };
			return { ...s1, sessionManager: sm, getSessionStats: stats, extensionRunner: runner, ...over } as any;
		};
		const mockRunOnce = (session: any, responseText: string, onCreated?: () => void) =>
			vi.mocked(runAgent).mockImplementationOnce(async (_c, _t, _p, opts: any) => {
				opts.onSessionCreated?.(session);
				onCreated?.();
				return { responseText, session, aborted: false, steered: false };
			});
		const exec = (name: string, params: Record<string, unknown>) => tools.get(name).execute("tc", params, undefined, undefined, context);

		const first = makeSession();
		mockRunOnce(first, FINAL_TEXT);
		const bgParams = { prompt: "Inspect src/index.ts", description: "Inspect exports", subagent_type: "recon", run_in_background: true };
		const id = /Agent ID: (\S+)/.exec(fx.textOf(await exec("Agent", bgParams)))![1];
		await fx.flush();
		const record = manager.getRecord(id)!;
		expect([record.session, record.contextPercent, record.messageCount]).toEqual([undefined, 33.6, 4]);
		await vi.waitFor(() => expect(first.dispose).toHaveBeenCalledOnce());

		const verbose = fx.textOf(await exec("get_subagent_result", { agent_id: id, verbose: true }));
		const v1 = ["Context: 34%", "--- Agent Conversation ---", "[User]: Inspect src/index.ts and summarize exports"];
		for (const s of [...v1, "[Tool Result (read)]: export default function subagentsExtension"]) expect(verbose).toContain(s);

		const secondStats = () => ({ tokens: { input: 60, output: 40, cacheWrite: 0 }, contextUsage: { percent: 51.2 } });
		const second = makeSession({ getSessionStats: secondStats });
		mockRunOnce(second, "Follow-up answer from reopened session.");
		const fg1 = { prompt: "Check named exports too", description: "Follow up", subagent_type: "recon" };
		expect(fx.textOf(await exec("Agent", { ...fg1, resume: id, run_in_background: false }))).toContain(
			"Follow-up answer from reopened session.",
		);
		expect([record.id, record.session, record.contextPercent]).toEqual([id, undefined, 51.2]);
		await vi.waitFor(() => expect(second.dispose).toHaveBeenCalledOnce());

		const listeners: ((ev: any) => void)[] = [];
		const thirdMessages = [...messages];
		const third = makeSession({ messages: thirdMessages, subscribe: vi.fn((fn: (ev: any) => void) => (listeners.push(fn), () => {})) });
		mockRunOnce(third, "Handled via @recon!", () => {
			const m1 = { role: "user", content: "One more @handle question" };
			const m2 = { role: "assistant", content: [{ type: "text", text: "Handled via @recon!" }] };
			for (const msg of [m1, m2]) {
				thirdMessages.push(msg as any);
				for (const fn of listeners) fn({ type: "message_end", message: msg });
			}
		});
		const uiCtx = fx.ctx();
		const inputEv = { type: "input", text: "@recon One more @handle question", source: "interactive" };
		expect(await lifecycle.get("input")(inputEv, uiCtx)).toEqual({ action: "handled" });
		expect(uiCtx.ui.notify).toHaveBeenCalledWith("Resuming @recon", "info");
		await record.promise;
		await vi.waitFor(() => expect(third.dispose).toHaveBeenCalledOnce());
		expect(record.session).toBeUndefined();
		const transcript = readFileSync(record.outputFile!, "utf-8");
		expect(transcript).toContain("One more @handle question");
		expect(transcript).toContain("Handled via @recon!");
		expect(transcript).not.toContain("Inspect src/index.ts and summarize exports");

		const [wf1, wf2] = [makeSession(), makeSession()];
		mockRunOnce(wf1, "wf step 1");
		mockRunOnce(wf2, "wf step 2");
		const wfHost = createWorkflowHost({ pi, ctx: context, manager, workflowId: "wf_reopen" });
		const wfReq = { agentId: "step-1", index: 0, prompt: "do step 1", label: "worker", agentType: "worker" };
		expect(await wfHost.spawnAgent(wfReq)).toMatchObject({ ok: true, text: "wf step 1" });
		await vi.waitFor(() => expect(wf1.dispose).toHaveBeenCalledOnce());
		expect(await wfHost.resumeAgent?.("step-1", "do step 2")).toMatchObject({ ok: true, text: "wf step 2" });
		await vi.waitFor(() => expect(wf2.dispose).toHaveBeenCalledOnce());
	});
});
