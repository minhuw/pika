import { afterEach, expect, it, vi } from "vitest";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { OrchestrationKernel } from "../../orchestration/src/kernel.ts";
import { WorkerRuntime } from "../../orchestration/src/runtime.ts";
import { registerWorkerTool } from "../../orchestration/src/worker-tool.ts";
import { createMockPiHarness } from "../../orchestration/tests/support/git-fixture.ts";
import goal from "../index.ts";

let runtime: WorkerRuntime | undefined;
afterEach(async () => {
	await runtime?.disposeSession("boundary");
	runtime = undefined;
	vi.useRealTimers();
});

it("wakes once per execution across real grouped and resumed orchestration worker notifications", async () => {
	vi.useFakeTimers();
	const finishers = new Map<string, () => void>();
	runtime = new WorkerRuntime({
		executor: (ctx) =>
			new Promise((resolve) => {
				finishers.set(ctx.request.prompt, () =>
					resolve({ text: "same result", usage: { input: 1, output: 1 } }),
				);
			}),
	});
	const kernel = new OrchestrationKernel(runtime);
	const producer = createMockPiHarness({ sessionId: "boundary" });
	const detach = runtime.attachSessionChannel("boundary", producer.pi);
	registerWorkerTool(producer.pi, kernel, () => false);
	runtime.onParentAgentStart("boundary");

	const spawn = (prompt: string, resumeWorkerId?: string) =>
		producer.tools.get("worker").execute(
			`call-${prompt}`,
			resumeWorkerId
				? { action: "resume", workerId: resumeWorkerId, prompt, background: true }
				: { action: "spawn", prompt, description: prompt, role: "worker", background: true },
			undefined,
			undefined,
			producer.ctx,
		);

	const sibling = await spawn("sibling");
	const target = await spawn("target");
	const siblingId = sibling.details.workerId as string;
	const id = target.details.workerId as string;

	const handlers: Record<string, Function> = {};
	const commands: Record<string, any> = {};
	const tools: Record<string, any> = {};
	const branch: any[] = [];
	const sent: any[] = [];
	const statuses: string[] = [];
	const goalCtx: any = {
		mode: "rpc",
		sessionManager: { getBranch: () => branch, getSessionId: () => "boundary" },
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort: () => {},
		ui: { notify: () => {}, setStatus: (_: string, s: string) => statuses.push(s) },
	};
	goal({
		on: (n: string, f: Function) => {
			handlers[n] = f;
		},
		registerCommand: (n: string, c: any) => {
			commands[n] = c;
		},
		registerTool: (t: any) => {
			tools[t.name] = t;
		},
		appendEntry: (customType: string, data: any) => branch.push({ type: "custom", customType, data }),
		sendMessage: (m: any) => sent.push(m),
		events: createEventBus(),
	} as any);

	handlers.session_start({ reason: "startup" }, goalCtx);
	await commands.goal.handler("objective", goalCtx);
	const start = () => handlers.before_agent_start({ messageType: "custom", message: sent.at(-1) }, goalCtx);
	const wait = (agentId: string, executionId: string) =>
		tools.goal_update.execute("", { state: "waiting", reason: "waiting", subagentExecutions: [{ id: agentId, executionId }] }, undefined, undefined, goalCtx);
	const deliver = (message: any) => handlers.message_start({ message: { role: "custom", ...message } }, goalCtx);
	const settle = () => handlers.agent_settled({ aborted: false }, goalCtx);

	start();
	const siblingExecution = sibling.details.executionId as string;
	expect(siblingExecution).toEqual(expect.any(String));
	await wait(siblingId, siblingExecution);
	settle();

	finishers.get("sibling")!();
	finishers.get("target")!();
	await vi.advanceTimersByTimeAsync(0);
	runtime.onParentTurnEnd("boundary", "toolUse");

	const first = producer.sentMessages[0]!.message;
	expect(first.details.id).toBe(siblingId);
	expect(first.details.others[0].id).toBe(id);
	const firstExecution = first.details.others[0].executionId;
	expect(firstExecution).toEqual(expect.any(String));
	deliver(first);
	settle();
	expect(sent).toHaveLength(2);

	start();
	const resumed = await spawn("target", id);
	const resumedExecution = resumed.details.executionId as string;
	expect(resumedExecution).toEqual(expect.any(String));
	expect(resumedExecution).not.toBe(firstExecution);
	await wait(id, resumedExecution);
	deliver(first);
	settle();
	expect(sent).toHaveLength(2);
	expect(statuses.at(-1)).toContain("waiting");

	finishers.get("target")!();
	await vi.advanceTimersByTimeAsync(0);
	runtime.onParentTurnEnd("boundary", "toolUse");

	const second = producer.sentMessages[1]!.message;
	expect(second.details.id).toBe(id);
	expect(second.details.executionId).toBe(resumedExecution);
	deliver(second);
	settle();
	expect(sent).toHaveLength(3);

	start();
	await wait(id, resumedExecution);
	deliver(second);
	settle();
	expect(sent).toHaveLength(3);
	expect(statuses.at(-1)).toContain("waiting");
	detach();
});
