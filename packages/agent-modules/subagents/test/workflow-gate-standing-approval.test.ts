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
	initGitRepo,
	makeExecPi,
	makeWorkflowRequest,
	runWorkflowBody,
} from "./helpers/suite-b-fixtures.js";

const STANDING_APPROVAL_KEY = Symbol.for("pi-extensions.standing-approval");
const BLOCK_REASON = "Blocked by self-driving mode: git push leaves this machine, and that waits for your user.";

interface TestStandingGrant {
	id: string;
	commonDir: string;
	toplevel: string;
	checkCommand?: (command: string, cwd: string) => string | undefined;
}

const setStandingGrants = (grants: TestStandingGrant[]) => {
	(globalThis as Record<symbol, unknown>)[STANDING_APPROVAL_KEY] = { grants: new Map(grants.map((g) => [g.id, g])) };
};

function makeGatePi(gate: (command: string, cwd: string) => ExecResult | Promise<ExecResult> = () => execResult({ stdout: "ok" })) {
	const gateRuns: Array<{ command: string; cwd: string }> = [];
	const pi = makeExecPi(async (command, args, options) => {
		if (command === "git") return undefined;
		const cwd = options?.cwd ?? "";
		const shellCommand = args[args.length - 1];
		gateRuns.push({ command: shellCommand, cwd });
		return await gate(shellCommand, cwd);
	});
	return { pi, gateRuns, exec: pi.exec as ReturnType<typeof vi.fn> };
}

describe("WorkflowHost executeGate standing-approval guard", () => {
	let repo: string;
	let manager: AgentManager;
	let previousRegistry: unknown;
	let hadPreviousRegistry: boolean;

	const grant = (id: string, checkCommand?: TestStandingGrant["checkCommand"]): TestStandingGrant => ({
		id,
		commonDir: join(repo, ".git"),
		toplevel: repo,
		checkCommand,
	});

	beforeEach(() => {
		const g = globalThis as Record<symbol, unknown>;
		hadPreviousRegistry = STANDING_APPROVAL_KEY in g;
		previousRegistry = g[STANDING_APPROVAL_KEY];
		delete g[STANDING_APPROVAL_KEY];
		registerAgents(new Map());
		repo = initGitRepo({ prefix: "pi-gate-standing-", files: { "README.md": "# standing gate test" } });
		manager = new AgentManager();
		vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, opts: any) => {
			writeFileSync(join(opts.cwd ?? repo, "child-work.txt"), "child output");
			return { responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false };
		});
	});

	afterEach(() => {
		const g = globalThis as Record<symbol, unknown>;
		if (hadPreviousRegistry) g[STANDING_APPROVAL_KEY] = previousRegistry;
		else delete g[STANDING_APPROVAL_KEY];
		manager.dispose();
		rmSync(repo, { recursive: true, force: true });
		vi.mocked(runAgent).mockReset();
	});

	it("blocks violating commands on runGate, isolated worktree, and runWorkflow without executing shell", async () => {
		const checkPush = vi.fn((cmd: string) => (/\bgit\s+push\b/.test(cmd) ? BLOCK_REASON : undefined));
		setStandingGrants([grant("grant-1", checkPush)]);

		const g1 = makeGatePi();
		const h1 = createWorkflowHost({ pi: g1.pi, ctx: ctx({ cwd: repo }), manager });
		expect(await h1.runGate!("git push origin main", { agentId: "agent-1" })).toEqual({ ok: false, output: BLOCK_REASON });
		expect(checkPush).toHaveBeenCalledTimes(1);
		expect(checkPush).toHaveBeenCalledWith("git push origin main", repo);
		expect(g1.exec).not.toHaveBeenCalled();
		expect(g1.gateRuns).toEqual([]);

		checkPush.mockClear();
		const g2 = makeGatePi();
		const rWt = await createWorkflowHost({ pi: g2.pi, ctx: ctx({ cwd: repo }), manager }).spawnAgent(
			makeWorkflowRequest({ agentId: "agent-1", label: "x", isolation: "worktree", gate: "git push origin main" }),
		);
		const wtPath = manager.listAgents()[0].worktree?.path;
		expect(wtPath).toBeTruthy();
		expect(checkPush).toHaveBeenCalledTimes(1);
		expect(checkPush).toHaveBeenCalledWith("git push origin main", wtPath);
		expect(g2.gateRuns).toEqual([]);
		expect(rWt.gate).toEqual({ ok: false, output: BLOCK_REASON });
		expect(existsSync(wtPath!)).toBe(false);

		const pubBlock = "Blocked by self-driving mode: npm publish leaves this machine.";
		const checkPub = vi.fn((cmd: string) => (/\bnpm\s+publish\b/.test(cmd) ? pubBlock : undefined));
		setStandingGrants([grant("grant-1", checkPub)]);
		const g3 = makeGatePi();
		const rWf = await runWorkflowBody('return await agent("x", { gate: "npm publish" });', {
			host: createWorkflowHost({ pi: g3.pi, ctx: ctx({ cwd: repo }), manager }),
		});
		expect(rWf.value).toBeNull();
		expect(g3.gateRuns).toEqual([]);
		expect(checkPub).toHaveBeenCalledWith("npm publish", repo);
		expect(agentEntries(rWf.progress).at(-1)?.error).toBe(pubBlock);
	});

	it("allows safe commands, checks all grants, and fails closed if checkCommand throws", async () => {
		const checkPush = vi.fn((cmd: string) => (/\bgit\s+push\b/.test(cmd) ? BLOCK_REASON : undefined));
		setStandingGrants([grant("grant-1", checkPush)]);
		const gOk = makeGatePi(() => execResult({ stdout: "42 passing" }));
		const rOk = await createWorkflowHost({ pi: gOk.pi, ctx: ctx({ cwd: repo }), manager }).runGate!("npm test", { agentId: "agent-1" });
		expect(checkPush).toHaveBeenCalledWith("npm test", repo);
		expect(gOk.gateRuns).toEqual([{ command: "npm test", cwd: repo }]);
		expect(rOk).toEqual({ ok: true, output: "42 passing" });

		const allowCheck = vi.fn(() => undefined);
		const blockCheck = vi.fn(() => BLOCK_REASON);
		setStandingGrants([grant("grant-no-check"), grant("grant-allow", allowCheck), grant("grant-block", blockCheck)]);
		const gMulti = makeGatePi();
		const rMulti = await createWorkflowHost({ pi: gMulti.pi, ctx: ctx({ cwd: repo }), manager }).runGate!("git push origin main", {
			agentId: "agent-1",
		});
		expect(allowCheck).toHaveBeenCalledWith("git push origin main", repo);
		expect(blockCheck).toHaveBeenCalledWith("git push origin main", repo);
		expect(gMulti.exec).not.toHaveBeenCalled();
		expect(gMulti.gateRuns).toEqual([]);
		expect(rMulti).toEqual({ ok: false, output: BLOCK_REASON });

		setStandingGrants([
			grant("grant-throws", () => {
				throw new Error("parser crash");
			}),
		]);
		const gThrow = makeGatePi();
		const rThrow = await createWorkflowHost({ pi: gThrow.pi, ctx: ctx({ cwd: repo }), manager }).runGate!("echo ok", {
			agentId: "agent-1",
		});
		expect(gThrow.exec).not.toHaveBeenCalled();
		expect(gThrow.gateRuns).toEqual([]);
		expect(rThrow.ok).toBe(false);
		expect(rThrow.output).toContain("parser crash");
	});

	it("preserves normal gate execution when absent or empty without allocating global symbol", async () => {
		const g1 = makeGatePi((cmd) =>
			cmd === "fail-cmd" ? execResult({ code: 1, stderr: "test failed" }) : execResult({ stdout: "all green" }),
		);
		const h1 = createWorkflowHost({ pi: g1.pi, ctx: ctx({ cwd: repo }), manager });
		expect(await h1.runGate!("git push origin main", { agentId: "agent-1" })).toEqual({ ok: true, output: "all green" });
		expect(await h1.runGate!("fail-cmd", { agentId: "agent-1" })).toEqual({ ok: false, output: "test failed" });
		expect(g1.gateRuns).toEqual([
			{ command: "git push origin main", cwd: repo },
			{ command: "fail-cmd", cwd: repo },
		]);
		expect(STANDING_APPROVAL_KEY in (globalThis as Record<symbol, unknown>)).toBe(false);

		setStandingGrants([]);
		const g2 = makeGatePi(() => execResult({ stdout: "ran" }));
		expect(
			await createWorkflowHost({ pi: g2.pi, ctx: ctx({ cwd: repo }), manager }).runGate!("git push origin main", { agentId: "agent-1" }),
		).toEqual({
			ok: true,
			output: "ran",
		});
		expect(g2.gateRuns).toEqual([{ command: "git push origin main", cwd: repo }]);
	});
});
