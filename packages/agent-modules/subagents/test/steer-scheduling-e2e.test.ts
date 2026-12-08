import { fileURLToPath } from "node:url";
import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCall, isSubagentContext, type PrintModeRun, type RunPrintModeOptions, runPrintMode } from "./helpers/print-mode-runner.js";
import { createTempDirs, deferred, sleep, writeAgentFile } from "./helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const BLOCKING_TOOL_EXTENSION = fileURLToPath(new URL("./fixtures/blocking-tool-ext.mjs", import.meta.url));
const COMPLETION_MARKER = "BACKGROUND_COMPLETION_VISIBLE";
const BLOCKING_TOOL_CONTROL = Symbol.for("pi-subagents:test:blocking-tool");
const TEXT_CHILD = "text-child";
const TEXT_CHILD_MD = '---\ndescription: "Replies with text only."\nrequire_tool_use: false\n---\nReply with the text you are asked for.\n';
const blockingToolCall = () => fauxToolCall("blocking_tool", {}, { id: "blocking-call" });
const bgTextChild = (description: string, prompt: string, id?: string) =>
	agentCall({ subagent_type: TEXT_CHILD, description, prompt, run_in_background: true }, id ? { id } : undefined);
const globals = globalThis as Record<symbol, Record<string, unknown> | undefined>;

function completionTexts(context: Context): string[] {
	return context.messages.flatMap((m) =>
		m.role === "user" && Array.isArray(m.content)
			? m.content.flatMap((b) => (b.type === "text" && b.text.includes(COMPLETION_MARKER) ? [b.text] : []))
			: [],
	);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, msg: () => string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, rej) => {
				timer = setTimeout(() => rej(new Error(msg())), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

describe("background completion steering scheduling", () => {
	const tmp = createTempDirs("subagents-steer-scheduling-");
	let run: PrintModeRun | undefined;
	let releaseBlockedTool: (() => void) | undefined;

	afterEach(async () => {
		releaseBlockedTool?.();
		releaseBlockedTool = undefined;
		await run?.dispose();
		run = undefined;
		delete globals[BLOCKING_TOOL_CONTROL];
		tmp.cleanup();
	});

	function startBlockingRun(opts: Pick<RunPrintModeOptions, "prompt" | "respond" | "onParentSession" | "beforeRun">) {
		const cwd = tmp.dir();
		writeAgentFile(cwd, TEXT_CHILD, TEXT_CHILD_MD);
		return runPrintMode({ cwd, hold: false, live: false, extensionPaths: [BLOCKING_TOOL_EXTENSION], ...opts });
	}

	it("finishes a blocking tool batch, then delivers the completion before the next model call", async () => {
		const blockingToolEntered = deferred<AbortSignal | undefined>();
		const blockingToolCompleted = deferred<AbortSignal | undefined>();
		const releaseBlockingTool = deferred<void>();
		const backgroundAgentCompleted = deferred<unknown>();
		releaseBlockedTool = releaseBlockingTool.resolve;
		globals[BLOCKING_TOOL_CONTROL] = { agentCompleted: backgroundAgentCompleted.resolve };

		let parentModelCalls = 0;
		let childModelCalls = 0;
		const completionVisibleByParentCall: boolean[] = [];
		let currentParentSession: AgentSession | undefined;

		const runPromise = startBlockingRun({
			prompt: "Start a background child and keep working with a blocking tool.",
			onParentSession: (s) => {
				currentParentSession = s;
			},
			respond: async (context) => {
				if (isSubagentContext(context)) {
					childModelCalls++;
					return COMPLETION_MARKER;
				}
				parentModelCalls++;
				const visible = completionTexts(context).length > 0;
				completionVisibleByParentCall.push(visible);
				if (visible) return "parent processed the completion";
				if (parentModelCalls === 1) return [bgTextChild("background child", "Reply with the completion marker."), blockingToolCall()];
				return "completion was missing";
			},
			beforeRun: () => {
				globals[BLOCKING_TOOL_CONTROL] = {
					...globals[BLOCKING_TOOL_CONTROL],
					entered: blockingToolEntered.resolve,
					release: releaseBlockingTool.promise,
					completed: blockingToolCompleted.resolve,
				};
			},
		});

		const toolSignalAtEntry = await withTimeout(
			blockingToolEntered.promise,
			10_000,
			() => `blocking tool was not entered; parent=${parentModelCalls} child=${childModelCalls}`,
		);
		expect(parentModelCalls).toBe(1);

		const completedAgentEvent = await withTimeout(
			backgroundAgentCompleted.promise,
			10_000,
			() => "background completion event was not emitted",
		);
		expect(completedAgentEvent).toEqual(expect.objectContaining({ description: "background child" }));
		await sleep(350);
		expect(childModelCalls).toBe(1);
		expect(parentModelCalls).toBe(1);
		expect(currentParentSession?.isStreaming).toBe(true);
		expect(currentParentSession?.messages.some((m) => m.role === "custom" && JSON.stringify(m.content).includes(COMPLETION_MARKER))).toBe(
			false,
		);

		expect(toolSignalAtEntry?.aborted).toBe(false);
		releaseBlockedTool?.();
		releaseBlockedTool = undefined;
		const toolSignalAtCompletion = await blockingToolCompleted.promise;

		run = await runPromise;
		expect(toolSignalAtCompletion?.aborted).toBe(false);
		expect(completionVisibleByParentCall[1]).toBe(true);
		expect(parentModelCalls).toBeGreaterThanOrEqual(2);
		expect(childModelCalls).toBe(1);
	});

	it("delivers children that finished during one tool batch together, in one message", async () => {
		const [blockingToolEntered, releaseBlockingTool, bothChildrenCompleted] = Array.from({ length: 3 }, () => deferred<void>());
		let completions = 0;
		globals[BLOCKING_TOOL_CONTROL] = {
			agentCompleted: () => {
				if (++completions === 2) bothChildrenCompleted.resolve();
			},
			entered: blockingToolEntered.resolve,
			release: releaseBlockingTool.promise,
			completed: () => {},
		};
		releaseBlockedTool = releaseBlockingTool.resolve;

		let completionMessagesAtSecondCall: string[] | undefined;
		let parentModelCalls = 0;

		const runPromise = startBlockingRun({
			prompt: "Start two background children and keep working with a blocking tool.",
			respond: async (context) => {
				if (isSubagentContext(context)) return COMPLETION_MARKER;
				parentModelCalls++;
				if (parentModelCalls === 1) {
					return [bgTextChild("first child", "first", "agent-1"), bgTextChild("second child", "second", "agent-2"), blockingToolCall()];
				}
				completionMessagesAtSecondCall ??= completionTexts(context);
				return "done";
			},
		});

		await blockingToolEntered.promise;
		await bothChildrenCompleted.promise;
		releaseBlockedTool?.();
		releaseBlockedTool = undefined;
		run = await runPromise;

		expect(completionMessagesAtSecondCall).toHaveLength(1);
		expect(completionMessagesAtSecondCall?.[0]).toContain("first child");
		expect(completionMessagesAtSecondCall?.[0]).toContain("second child");
	});
});
