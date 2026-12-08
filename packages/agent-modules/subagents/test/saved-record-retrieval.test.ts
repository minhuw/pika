import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
	const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { type RunResult, resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { clearSubagentGlobals, ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/suite-b-fixtures.js";

let hermetic: Hermetic | undefined;
let booted: Map<string, any> | undefined;

const branchCtx = (branch: any[]) => ctx({ sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch) } });
const runRes = (overrides: Partial<RunResult> = {}) => ({
	responseText: "THE-FULL-RESULT",
	session: { dispose: vi.fn() } as any,
	aborted: false,
	steered: false,
	...overrides,
});

beforeEach(() => {
	hermetic = hermeticDir({ settings: { schedulingEnabled: false } });
	vi.mocked(runAgent).mockReset();
	vi.mocked(resumeAgent).mockReset();
});

afterEach(async () => {
	await booted?.get("session_shutdown")?.();
	clearSubagentGlobals();
	booted = undefined;
	hermetic?.restore();
	hermetic = undefined;
});

function boot(branch: any[]) {
	const { pi, tools, lifecycle } = makePi();
	pi.appendEntry = vi.fn((customType: string, data: unknown) => branch.push({ type: "custom", customType, data }));
	subagentsExtension(pi);
	booted = lifecycle;
	const context = branchCtx(branch);
	const spawn = (params: Record<string, unknown> = {}, tcId = "tc-spawn") =>
		tools
			.get("Agent")
			.execute(
				tcId,
				{ prompt: "Review.", description: "Review", subagent_type: "recon", run_in_background: false, ...params },
				undefined,
				undefined,
				context,
			);
	const read = (agentId: string) =>
		tools.get("get_subagent_result").execute("tc-read", { agent_id: agentId }, undefined, undefined, context).then(textOf);
	const shutdown = async () => {
		await lifecycle.get("session_shutdown")?.();
		booted = undefined;
	};
	return { spawn, read, shutdown };
}

async function finishedAgent(
	branch: any[],
	run: Partial<RunResult> = {},
	resumed?: Awaited<ReturnType<typeof resumeAgent>>,
	spawnParams: Record<string, unknown> = {},
): Promise<string> {
	vi.mocked(runAgent).mockResolvedValue(runRes(run));
	const { spawn, shutdown } = boot(branch);
	const id = ((await spawn(spawnParams)) as any).details.agentId;
	if (resumed) {
		vi.mocked(resumeAgent).mockResolvedValue(resumed);
		await spawn({ prompt: "Continue.", description: "Continue", resume: id }, "tc-resume");
	}
	await shutdown();
	return id;
}

const findRecord = (branch: any[], id: string) => branch.find((e) => e.customType === "subagents:record" && e.data.id === id);
const readAfterReload = (branch: any[], agentId: string): Promise<string> => boot(branch).read(agentId);

describe("get_subagent_result falls back to the saved record", () => {
	it("reads saved record after reload, reports finish timestamp (#436), and handles unknown ids", async () => {
		const branch: any[] = [];
		const id = await finishedAgent(branch);
		const saved = findRecord(branch, id);
		expect(saved).toBeDefined();

		const out = await readAfterReload(branch, id);
		for (const s of [`Agent: ${id}`, "Status: completed", "THE-FULL-RESULT", "saved record"]) expect(out).toContain(s);

		const completedAt = Date.now() - 2 * 86_400_000 - 3 * 3_600_000;
		saved.data.startedAt = completedAt - 5_000;
		saved.data.completedAt = completedAt;
		expect(await readAfterReload(branch, id)).toContain(`Finished: ${new Date(completedAt).toISOString().slice(0, 16)}Z (2d ago)`);
		expect(await readAfterReload(branch, "3f1320a7-74ec-422")).toContain("Agent not found");
	});

	it("returns foreground resume outcome and preserves failed run partial output", async () => {
		const b1: any[] = [];
		const resumedId = await finishedAgent(b1, {}, { text: "THE-RESUMED-RESULT", aborted: false, steered: false });
		const resumedOut = await readAfterReload(b1, resumedId);
		expect(resumedOut).toContain("THE-RESUMED-RESULT");
		expect(resumedOut).not.toContain("THE-FULL-RESULT");

		const b2: any[] = [];
		const failedId = await finishedAgent(b2, { responseText: "THE-PARTIAL-OUTPUT", failure: "provider error" });
		const failedOut = await readAfterReload(b2, failedId);
		expect(failedOut).toContain("Status: error");
		expect(failedOut).toContain("Error: provider error\n\nPartial output before the failure:\nTHE-PARTIAL-OUTPUT");
	});

	it("resolves saved records by alias, type handle, latest reused handle, and disambiguated handle", async () => {
		const branch: any[] = [];
		const first = await finishedAgent(branch, { responseText: "THE-NAMED-RESULT" }, undefined, { name: "auth-audit" });
		expect(findRecord(branch, first).data).toMatchObject({ handle: "recon", alias: "auth-audit" });

		const r1 = boot(branch).read;
		const byName = await r1("Auth-Audit");
		for (const s of [`Agent: ${first}`, "Status: completed", "THE-NAMED-RESULT", "saved record"]) expect(byName).toContain(s);
		const byType = await r1("Recon");
		for (const s of [`Agent: ${first}`, "THE-NAMED-RESULT", "saved record"]) expect(byType).toContain(s);
		expect(byType).toMatch(/\nFinished: \d{4}-\d\d-\d\dT\d\d:\d\dZ \(<1m ago\)\n/);
		expect(await r1("no-such-handle")).toContain("Agent not found");

		const second = await finishedAgent(branch, { responseText: "SECOND-RESULT" });
		const r2 = boot(branch).read;
		const latest = await r2("recon");
		expect(latest).toContain(`Agent: ${second}`);
		expect(latest).toContain("SECOND-RESULT");
		expect(latest).not.toContain("THE-NAMED-RESULT");

		for (const key of ["auth-audit", first]) {
			const out = await r2(key);
			expect(out).toContain(`Agent: ${first}`);
			expect(out).toContain("THE-NAMED-RESULT");
			expect(out).not.toContain("SECOND-RESULT");
		}

		// Disambiguated type handle (recon-2) in a single activation
		const b2: any[] = [];
		const { spawn, shutdown } = boot(b2);
		vi.mocked(runAgent).mockResolvedValueOnce(runRes({ responseText: "FIRST-RESULT" }));
		await spawn();
		vi.mocked(runAgent).mockResolvedValueOnce(runRes({ responseText: "SECOND-RESULT" }));
		const disambig = ((await spawn()) as any).details.agentId as string;
		expect(findRecord(b2, disambig)?.data.handle).toBe("recon-2");
		await shutdown();

		const out = await readAfterReload(b2, "Recon-2");
		expect(out).toContain(`Agent: ${disambig}`);
		expect(out).toContain("SECOND-RESULT");
		expect(out).not.toContain("FIRST-RESULT");
	});
});
