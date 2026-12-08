import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

import { AgentManager } from "../src/agent-manager.js";
import { runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import {
	agentEntries,
	ctx,
	type ExecResult,
	execResult,
	gitExec,
	initGitRepo,
	makeExecPi,
	makeWorkflowRequest,
	runWorkflowBody,
} from "./helpers/suite-b-fixtures.js";

const CHILD_FILE = "child-work.txt";

interface GateRun {
	command: string;
	cwd: string;
	existed: boolean;
	sawChildWork: boolean;
}

function makeGatePi(gate: (command: string) => ExecResult | Promise<ExecResult> = () => execResult({ stdout: "3 passing" })) {
	const gateRuns: GateRun[] = [];
	const pi = makeExecPi(async (command, args, options) => {
		if (command === "git") return undefined;
		const cwd = options?.cwd ?? "";
		const shellCommand = args[args.length - 1];
		gateRuns.push({ command: shellCommand, cwd, existed: existsSync(cwd), sawChildWork: existsSync(join(cwd, CHILD_FILE)) });
		return await gate(shellCommand);
	});
	return { pi, gateRuns };
}

const spawnRequest = (overrides = {}) => makeWorkflowRequest({ prompt: "fix the failing test", label: "impl", ...overrides });

describe("workflow gate + worktree integration", () => {
	let repo: string;
	let manager: AgentManager;

	beforeEach(() => {
		registerAgents(new Map());
		repo = initGitRepo({ prefix: "pi-gate-repo-", files: { "README.md": "# gate" } });
		manager = new AgentManager();
		vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, opts: any) => {
			writeFileSync(join(opts.cwd ?? repo, CHILD_FILE), "the child wrote this");
			return { responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false };
		});
	});

	afterEach(() => {
		manager.dispose();
		rmSync(repo, { recursive: true, force: true });
		vi.mocked(runAgent).mockReset();
	});

	it("runs gate inside child worktree before teardown, and keeps worktree cleaned up", async () => {
		const { pi, gateRuns } = makeGatePi();
		const host = createWorkflowHost({ pi, ctx: ctx({ cwd: repo }), manager });
		const result = await host.spawnAgent(spawnRequest({ isolation: "worktree", gate: "npm test" }));

		const worktreePath = manager.listAgents()[0].worktree?.path;
		expect(worktreePath).toBeDefined();
		expect(gateRuns).toEqual([{ command: "npm test", cwd: worktreePath, existed: true, sawChildWork: true }]);
		expect(gateRuns[0].cwd).not.toBe(repo);
		expect(result).toMatchObject({ ok: true, gate: { ok: true, output: "3 passing" } });
		expect(existsSync(worktreePath!)).toBe(false);
	});

	it.each([
		[
			"failing output",
			() => execResult({ code: 1, stderr: "FAIL src/auth.test.ts\n1 failing" }),
			"npm test",
			"FAIL src/auth.test.ts\n1 failing",
		],
		["silent failure", () => execResult({ stdout: "  ", code: 1 }), "npm run lint", "Gate command failed: npm run lint"],
		[
			"thrown exec",
			() => {
				throw new Error("spawn sh ENOENT");
			},
			"npm test",
			"spawn sh ENOENT",
		],
	])("handles %s gate inside worktree once and cleans up", async (_name, gateFn, cmd, expectedError) => {
		const { pi, gateRuns } = makeGatePi(gateFn);
		const host = createWorkflowHost({ pi, ctx: ctx({ cwd: repo }), manager });
		const result = await runWorkflowBody(`return await agent("x", { gate: ${JSON.stringify(cmd)}, isolation: "worktree" });`, { host });

		expect(result).toMatchObject({ status: "completed", value: null });
		expect(agentEntries(result.progress).at(-1)).toMatchObject({ state: "error", error: expectedError });
		expect(gateRuns).toHaveLength(1);
		expect(gateRuns[0]).toMatchObject({ cwd: manager.listAgents()[0].worktree?.path, sawChildWork: true });
		expect(existsSync(manager.listAgents()[0].worktree!.path)).toBe(false);
	});

	it("counts killed gate as failed even with exit code 0", async () => {
		const { pi } = makeGatePi(() => execResult({ code: 0, killed: true }));
		const result = await createWorkflowHost({ pi, ctx: ctx({ cwd: repo }), manager }).spawnAgent(
			spawnRequest({ isolation: "worktree", gate: "sleep 999" }),
		);
		expect(result.gate?.ok).toBe(false);
		expect(result.gate?.output).toMatch(/timed out/);
	});

	it("gates a steered child and skips the gate for a failed child", async () => {
		vi.mocked(runAgent).mockImplementationOnce(async (_ctx: any, _type: any, _prompt: any, opts: any) => {
			writeFileSync(join(opts.cwd, CHILD_FILE), "steered work");
			return { responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: true };
		});
		const g1 = makeGatePi();
		const rSteered = await createWorkflowHost({ pi: g1.pi, ctx: ctx({ cwd: repo }), manager }).spawnAgent(
			spawnRequest({ isolation: "worktree", gate: "npm test" }),
		);
		expect(manager.listAgents()[0].status).toBe("steered");
		expect(rSteered.ok).toBe(true);
		expect(g1.gateRuns).toHaveLength(1);
		expect(g1.gateRuns[0]).toMatchObject({ cwd: manager.listAgents()[0].worktree?.path, sawChildWork: true });

		vi.mocked(runAgent).mockResolvedValueOnce({
			responseText: "",
			session: { dispose: vi.fn() } as any,
			aborted: false,
			steered: false,
			failure: "provider exploded",
		} as any);
		const g2 = makeGatePi();
		const rFail = await createWorkflowHost({ pi: g2.pi, ctx: ctx({ cwd: repo }), manager }).spawnAgent(
			spawnRequest({ isolation: "worktree", gate: "npm test" }),
		);
		expect(rFail).toMatchObject({ ok: false, error: "provider exploded" });
		expect(rFail.gate).toBeUndefined();
		expect(g2.gateRuns).toEqual([]);
		expect(existsSync(manager.listAgents().find((a) => a.status === "error")!.worktree!.path)).toBe(false);
	});

	it("runs gate in session tree when non-isolated", async () => {
		const g1 = makeGatePi();
		const rMain = await runWorkflowBody('return await agent("x", { gate: "npm test" });', {
			host: createWorkflowHost({ pi: g1.pi, ctx: ctx({ cwd: repo }), manager }),
		});
		expect(rMain.value).toBe("done");
		expect(g1.gateRuns).toHaveLength(1);
		expect(g1.gateRuns[0].cwd).toBe(repo);
		expect(manager.listAgents()[0].worktree).toBeUndefined();
	});

	it("commits ungated worktree changes onto branch without running gates", async () => {
		const g2 = makeGatePi();
		const rUngated = await createWorkflowHost({ pi: g2.pi, ctx: ctx({ cwd: repo }), manager }).spawnAgent(
			spawnRequest({ isolation: "worktree" }),
		);
		expect(g2.gateRuns).toEqual([]);
		expect(rUngated.ok).toBe(true);
		const rec = manager.listAgents()[0];
		expect(rec.worktreeResult?.hasChanges).toBe(true);
		expect(gitExec(repo, ["show", "--name-only", "--format=", rec.worktreeResult!.branch!])).toContain(CHILD_FILE);
		expect(existsSync(rec.worktree!.path)).toBe(false);
	});
});
