import { describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async (o) => ({ ...(await o<object>()), runAgent: vi.fn() }));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import * as fx from "./helpers/suite-b-fixtures.js";

const runResult = () => ({ responseText: "THE-RESULT-PAYLOAD", session: { dispose: vi.fn() } as any, aborted: false, steered: false });
function deferredRuns() {
	const resolvers: Array<() => void> = [];
	vi.mocked(runAgent).mockImplementation(() => new Promise((r) => void resolvers.push(() => r(runResult()))) as any);
	return resolvers;
}
const getRes = (tools: Map<string, any>, params: Record<string, unknown>, signal?: AbortSignal) =>
	tools.get("get_subagent_result").execute("tc", params, signal, undefined, fx.ctx());

async function spawnBg(tools: Map<string, any>) {
	const p = { prompt: "go", description: "queued-wait test agent", subagent_type: "worker", run_in_background: true };
	const r = await tools.get("Agent").execute("tc-spawn", p, undefined, undefined, fx.ctx());
	return { id: /Agent ID: (\S+)/.exec(fx.textOf(r))![1], queued: fx.textOf(r).includes("queued in background") };
}
async function spawnUntilQueued(tools: Map<string, any>): Promise<string> {
	for (let i = 0; i < 20; i++) {
		const { id, queued } = await spawnBg(tools);
		if (queued) return id;
	}
	expect.unreachable("expected to hit the concurrency limit within 20 spawns");
}
async function abortWait(tools: Map<string, any>, id: string) {
	const ac = new AbortController();
	const removeListener = vi.spyOn(ac.signal, "removeEventListener");
	const p = getRes(tools, { agent_id: id, wait: true }, ac.signal);
	const waitOutcome = p.then(
		() => "resolved",
		(e: unknown) => (e instanceof Error ? e.name : String(e)),
	);
	ac.abort();
	const outcome = await Promise.race([waitOutcome, new Promise<string>((r) => setTimeout(() => r("timed-out"), 100))]);
	return { outcome, waitOutcome, removeListener };
}
async function drain(resolvers: Array<() => void>, stepMs: number, check: () => Promise<boolean> | boolean) {
	for (let i = 0; i < 40 && !(await check()); i++) {
		while (resolvers.length > 0) resolvers.shift()!();
		await fx.flush();
		await fx.sleep(stepMs);
	}
}

describe("get_subagent_result wait:true on a queued agent", () => {
	it("waits through queue start and returns the result (no 'still running')", async () => {
		const { pi, tools, lifecycle } = fx.makePi();
		subagentsExtension(pi);
		const resolvers = deferredRuns();
		const queuedId = await spawnUntilQueued(tools);
		const waitPromise = getRes(tools, { agent_id: queuedId, wait: true });
		let settled = false;
		void waitPromise.then(() => void (settled = true));
		await drain(resolvers, 100, () => settled);

		const result = await waitPromise;
		expect(fx.textOf(result)).toContain("THE-RESULT-PAYLOAD");
		expect(fx.textOf(result)).not.toContain("still running");
		await fx.sleep(350);
		expect(JSON.stringify(pi.sendMessage.mock.calls)).not.toContain(queuedId);
		await lifecycle.get("session_shutdown")?.();
	}, 20_000);

	it("aborts a running result wait without aborting or consuming the child", async () => {
		const { pi, tools, lifecycle } = fx.makePi();
		subagentsExtension(pi);
		let resolveRun: (() => void) | undefined;
		let childSignal: AbortSignal | undefined;
		vi.mocked(runAgent).mockImplementation(
			(_c, _t, _p, opts) => new Promise((r) => void ((childSignal = opts.signal), (resolveRun = () => r(runResult())))),
		);
		const { id } = await spawnBg(tools);
		const { outcome, waitOutcome, removeListener } = await abortWait(tools, id);
		const childWasAborted = childSignal?.aborted;
		resolveRun?.();
		await fx.flush();
		await waitOutcome;
		await fx.sleep(350);

		const completed = await getRes(tools, { agent_id: id });
		await lifecycle.get("session_shutdown")?.();
		expect(outcome).toBe("AbortError");
		expect(childWasAborted).toBe(false);
		expect(removeListener).toHaveBeenCalledTimes(1);
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(fx.textOf(completed)).toContain("THE-RESULT-PAYLOAD");
	});

	it("aborts a queued result wait before the agent starts", async () => {
		const { pi, tools, lifecycle } = fx.makePi();
		subagentsExtension(pi);
		const resolvers = deferredRuns();
		const queuedId = await spawnUntilQueued(tools);
		const { outcome, waitOutcome } = await abortWait(tools, queuedId);
		let completed: any;
		await drain(resolvers, 25, async () => {
			const res = await getRes(tools, { agent_id: queuedId });
			if (fx.textOf(res).includes("THE-RESULT-PAYLOAD")) completed = res;
			return Boolean(completed);
		});
		await waitOutcome;
		await lifecycle.get("session_shutdown")?.();
		expect(outcome).toBe("AbortError");
		expect(fx.textOf(completed)).toContain("THE-RESULT-PAYLOAD");
	});
});
