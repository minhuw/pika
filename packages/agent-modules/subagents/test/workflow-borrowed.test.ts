import { describe, expect, it } from "vitest";
import type { WorkflowAgentEntry, WorkflowEntry } from "../src/workflow/progress.js";
import type { WorkflowHost, WorkflowSpawnResult } from "../src/workflow/runtime.js";
import {
	agentEntries,
	deferred,
	runWorkflowBody as run,
	type StubWorkflowHostOptions,
	sleep,
	stubWorkflowHost,
} from "./helpers/suite-b-fixtures.js";

const stubHost = (opts?: Exclude<StubWorkflowHostOptions, (...args: any[]) => any>) => stubWorkflowHost({ includeOptional: true, ...opts });

const latest = (progress: readonly WorkflowEntry[], index: number): WorkflowAgentEntry | undefined =>
	agentEntries(progress)
		.filter((e) => e.index === index)
		.at(-1);

describe("gate", () => {
	it("maps failing/passing/silent/host-verdict gates and preserves accounting", async () => {
		const fail = stubHost({ gate: () => ({ ok: false, output: "FAIL src/auth.test.ts\n1 failing" }) });
		const rFail = await run('return await agent("fix the auth test", { gate: "npm test" });', { host: fail.host });
		expect(rFail).toMatchObject({ status: "completed", value: null });
		const eFail = latest(rFail.progress, 0);
		expect(eFail).toMatchObject({ state: "error", error: "FAIL src/auth.test.ts\n1 failing" });
		expect(eFail?.skipped).toBeUndefined();
		expect(fail.gateCalls).toEqual([{ command: "npm test", agentId: "wf-agent-0", cwd: undefined }]);

		const pass = stubHost({ gate: () => ({ ok: true, output: "42 passing" }) });
		const rPass = await run('return await agent("fix it", { gate: "npm test" });', { host: pass.host });
		expect(rPass).toMatchObject({ status: "completed", value: "ok:fix it" });
		const ePass = latest(rPass.progress, 0);
		expect(ePass?.state).toBe("done");
		expect(ePass?.error).toBeUndefined();
		expect(pass.gateCalls).toHaveLength(1);

		const acct = stubHost({
			reply: () => ({ ok: true, text: "done", tokens: 1234, toolCalls: 7 }),
			gate: () => ({ ok: false, output: "boom" }),
		});
		const rAcct = await run('return await agent("x", { gate: "npm test" });', { host: acct.host });
		const eAcct = latest(rAcct.progress, 0);
		expect(eAcct).toMatchObject({ tokens: 1234, toolCalls: 7 });
		expect(eAcct?.resultPreview).toBeUndefined();

		const silent = stubHost({ gate: () => ({ ok: false, output: "   " }) });
		const rSilent = await run('return await agent("x", { gate: "npm run lint" });', { host: silent.host });
		expect(latest(rSilent.progress, 0)?.error).toBe("Gate command failed: npm run lint");
	});

	it("skips gate on failed or skipped agents and propagates worktree cwd", async () => {
		const dead = stubHost({ reply: () => ({ ok: false, error: "child exploded" }) });
		const rDead = await run('return await agent("x", { gate: "npm test" });', { host: dead.host });
		expect(dead.gateCalls).toEqual([]);
		expect(latest(rDead.progress, 0)?.error).toBe("child exploded");
		expect(rDead.value).toBeNull();

		const skip = stubHost({ reply: () => ({ ok: false, skipped: true, error: "Skipped by user." }) });
		const rSkip = await run('return await agent("x", { gate: "npm test" });', { host: skip.host });
		expect(skip.gateCalls).toEqual([]);
		expect(latest(rSkip.progress, 0)).toMatchObject({ state: "error", skipped: true });

		const wt = stubHost({
			reply: (req) => (req.isolation === "worktree" ? { ok: true, text: "done", cwd: "/tmp/wt-review" } : { ok: true, text: "done" }),
		});
		await run(
			'await agent("in a worktree", { gate: "npm test", isolation: "worktree" });\nawait agent("in the main tree", { gate: "npm test" });\nreturn null;',
			{
				host: wt.host,
				concurrency: 1,
			},
		);
		expect(wt.gateCalls).toEqual([
			{ command: "npm test", agentId: "wf-agent-0", cwd: "/tmp/wt-review" },
			{ command: "npm test", agentId: "wf-agent-1", cwd: undefined },
		]);
	});

	it("accepts host-returned gate verdicts without re-running, omits gate when ungated, and rejects invalid/unsupported gates", async () => {
		const hFail = stubHost({ reply: () => ({ ok: true, text: "done", gate: { ok: false, output: "1 failing" } }) });
		const rFail = await run('return await agent("x", { gate: "npm test", isolation: "worktree" });', { host: hFail.host });
		expect(hFail.calls[0].gate).toBe("npm test");
		expect(hFail.gateCalls).toEqual([]);
		expect(rFail.value).toBeNull();
		expect(latest(rFail.progress, 0)?.error).toBe("1 failing");

		const hPass = stubHost({ reply: () => ({ ok: true, text: "42", gate: { ok: true, output: "3 passing" } }) });
		const rPass = await run('return await agent("x", { gate: "npm test", isolation: "worktree" });', { host: hPass.host });
		expect(rPass.value).toBe("42");
		expect(latest(rPass.progress, 0)?.state).toBe("done");
		expect(hPass.gateCalls).toEqual([]);

		const hSilent = stubHost({ reply: () => ({ ok: true, text: "done", gate: { ok: false, output: "  " } }) });
		const rSilent = await run('return await agent("x", { gate: "npm test" });', { host: hSilent.host });
		expect(latest(rSilent.progress, 0)?.error).toBe("Gate command failed: npm test");

		const ungated = stubHost();
		await run('return await agent("x");', { host: ungated.host });
		expect(ungated.calls[0].gate).toBeUndefined();

		const empty = stubHost();
		const rEmpty = await run('return await agent("x", { gate: "  " });', { host: empty.host });
		expect(rEmpty.status).toBe("failed");
		expect(rEmpty.error).toContain("agent() opts.gate requires a non-empty string.");
		expect(empty.calls).toEqual([]);

		const gateless: WorkflowHost = { spawnAgent: empty.host.spawnAgent, abortAgent: empty.host.abortAgent };
		const rNoGate = await run('return await agent("x", { gate: "npm test" });', { host: gateless });
		expect(rNoGate).toMatchObject({ status: "failed", error: "This workflow host cannot run gate commands." });
	});
});

describe("resume", () => {
	it("continues a labeled child (including gate-rejected), reports progress, and respects semaphore", async () => {
		const { host, calls, resumeCalls } = stubHost();
		const r1 = await run(
			'const first = await agent("write the parser", { label: "impl", agentType: "recon" });\nconst second = await agent("now handle escapes", { resume: "impl" });\nreturn [first, second];',
			{ host },
		);
		expect(r1).toMatchObject({ status: "completed", value: ["ok:write the parser", "resumed:now handle escapes"] });
		expect(calls).toHaveLength(1);
		expect(resumeCalls).toEqual([{ agentId: "wf-agent-0", prompt: "now handle escapes" }]);
		const eRes = latest(r1.progress, 1);
		expect(eRes).toMatchObject({
			state: "done",
			agentId: "wf-agent-0",
			agentType: "recon",
			label: "impl",
			promptPreview: "now handle escapes",
		});
		expect(eRes?.model).toBeUndefined();
		expect(agentEntries(r1.progress).filter((e) => e.index === 1)).toHaveLength(3);

		let active = 0;
		let peak = 0;
		const occupy = async (): Promise<WorkflowSpawnResult> => {
			peak = Math.max(peak, ++active);
			await sleep(15);
			active--;
			return { ok: true, text: "done" };
		};
		const rSem = await run(
			'await agent("seed", { label: "impl" });\nawait parallel([() => agent("more", { resume: "impl" }), () => agent("fresh one")]);\nreturn null;',
			{ host: stubHost({ reply: occupy, resume: occupy }).host, concurrency: 1 },
		);
		expect(rSem.status).toBe("completed");
		expect(peak).toBe(1);

		const gated = stubHost({ gate: () => ({ ok: false, output: "1 failing" }) });
		const rGate = await run(
			'const first = await agent("fix it", { label: "impl", gate: "npm test" });\nconst second = await agent("still failing, try again", { resume: "impl" });\nreturn [first, second];',
			{ host: gated.host },
		);
		expect(rGate.value).toEqual([null, "resumed:still failing, try again"]);
		expect(gated.resumeCalls).toHaveLength(1);
	});

	it("reports unknown/missing/failed resume targets and unsupported hosts", async () => {
		const unknown = await run(
			'await agent("a", { label: "scan" });\nawait agent("b", { label: "impl" });\nawait agent("c", { resume: "implement" });\nreturn null;',
			{ host: stubHost().host },
		);
		expect(unknown.status).toBe("failed");
		expect(unknown.error).toContain('the label "implement"');
		expect(unknown.error).toContain('Known labels: "scan", "impl".');

		const none = await run('return await agent("c", { resume: "impl" });', { host: stubHost().host });
		expect(none.status).toBe("failed");
		expect(none.error).toContain("No agent has completed yet.");

		const failedTarget = await run('await agent("a", { label: "impl" });\nawait agent("b", { resume: "impl" });\nreturn null;', {
			host: stubHost({ reply: () => ({ ok: false, error: "child exploded" }) }).host,
		});
		expect(failedTarget.status).toBe("failed");
		expect(failedTarget.error).toContain("No agent has completed yet.");

		const base = stubHost().host;
		const resumeless: WorkflowHost = { spawnAgent: base.spawnAgent, abortAgent: base.abortAgent, runGate: base.runGate };
		const noRes = await run('await agent("a", { label: "impl" });\nawait agent("b", { resume: "impl" });\nreturn null;', {
			host: resumeless,
		});
		expect(noRes).toMatchObject({ status: "failed", error: "This workflow host cannot resume agents." });
	});

	describe("guardrails", () => {
		it.each([
			[
				"gate",
				'await agent("a", { label: "impl" });\nawait agent("b", { resume: "impl", gate: "npm test" });',
				"agent() opts.gate cannot be combined with opts.resume.",
			],
			[
				"agentType",
				'await agent("b", { resume: "impl", agentType: "recon" });',
				"agent() opts.resume and opts.agentType are mutually exclusive",
			],
			["model", 'await agent("b", { resume: "impl", model: "haiku" });', "Model overrides are unavailable"],
			[
				"isolation",
				'await agent("b", { resume: "impl", isolation: "worktree" });',
				"agent() opts.resume and opts.isolation are mutually exclusive",
			],
			["effort", 'await agent("b", { resume: "impl", effort: "high" });', "agent() opts.resume and opts.effort are mutually exclusive"],
			["empty label", 'await agent("b", { resume: "" });', "agent() opts.resume requires a non-empty string."],
			[
				"blank prompt",
				'await agent("a", { label: "impl" });\nawait agent("   ", { resume: "impl" });',
				"agent(prompt) requires a non-empty string.",
			],
		])("rejects invalid resume (%s)", async (_name, body, expected) => {
			const { host, resumeCalls } = stubHost();
			const result = await run(`${body}\nreturn null;`, { host });
			expect(result.status).toBe("failed");
			expect(result.error).toContain(expected);
			expect(resumeCalls).toEqual([]);
		});
	});
});

describe("unawaited launches", () => {
	it("fails and aborts dropped launches in call order", async () => {
		const hang = () => new Promise<WorkflowSpawnResult>(() => {});
		const one = stubHost({ reply: hang });
		const r1 = await run('agent("scan the repo", { label: "scan" });\nreturn "done";', { host: one.host });
		expect(r1).toMatchObject({
			status: "failed",
			error: "workflow script completed with unawaited agent launch(es): 'scan'. Await or return each launch.",
		});
		expect(r1.value).toBeUndefined();
		expect(one.aborted).toEqual(["wf-agent-0"]);

		const two = await run('agent("a", { label: "label-a" });\nagent("b", { label: "label-b" });\nreturn null;', {
			host: stubHost({ reply: hang }).host,
			concurrency: 4,
		});
		expect(two.error).toBe("workflow script completed with unawaited agent launch(es): 'label-a', 'label-b'. Await or return each launch.");
	});

	it("allows awaited, already-settled, and user-aborted runs", async () => {
		const slow = stubHost({
			reply: async (req) => {
				if (req.prompt === "slow") await sleep(40);
				return { ok: true, text: `ok:${req.prompt}` };
			},
		});
		const awaited = await run(
			'const held = agent("slow");\nconst values = await parallel([() => agent("p1"), () => agent("p2")]);\nconst out = await pipeline(["x"], async (item) => await agent("s1:" + item));\nreturn [await held, values, out];',
			{ host: slow.host, concurrency: 4 },
		);
		expect(awaited).toMatchObject({ status: "completed", value: ["ok:slow", ["ok:p1", "ok:p2"], ["ok:s1:x"]] });

		const settled = await run('agent("fire and forget");\nawait agent("awaited");\nreturn "done";', {
			host: stubHost().host,
			concurrency: 4,
		});
		expect(settled).toMatchObject({ status: "completed", value: "done" });

		const controller = new AbortController();
		const running = deferred();
		const abortedPromise = run('agent("dropped", { label: "drop" });\nawait agent("blocks forever");\nreturn null;', {
			host: stubHost({ reply: () => new Promise<WorkflowSpawnResult>(() => {}) }).host,
			concurrency: 4,
			signal: controller.signal,
			onProgress: (entries) => {
				if (entries.some((e) => e.type === "workflow_agent" && e.startedAt != null)) running.resolve();
			},
		});
		await running.promise;
		controller.abort();
		const aborted = await abortedPromise;
		expect(aborted).toMatchObject({ status: "killed", error: "Workflow aborted." });
		expect(aborted.error).not.toContain("unawaited");
	});
});
