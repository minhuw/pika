import { writeFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { STATUS_KEY } from "../../src/config.ts";
import { openRun } from "../../src/run/store.ts";
import { createGitFixture } from "../support/git-fixture.ts";
import { until } from "../steps/harness.ts";
import { harness, VALID_GOAL } from "./harness.ts";

it("publishes live Herder check and verification status beside other statuses and clears it on shutdown", async () => {
	const fixture = createGitFixture();
	const h = harness({ cwd: fixture.dir });
	let releaseVerify = () => {};
	let verification: Promise<unknown> | undefined;
	const statusCtx = {
		...h.ctx,
		mode: "tui",
		model: { id: "test-model", provider: "test", reasoning: false },
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => ({ percent: 25, tokens: 2500, contextWindow: 10_000 }),
		sessionManager: { ...h.ctx.sessionManager, getEntries: () => [], getLeafId: () => "leaf", getBranch: () => [] },
	} as unknown as ExtensionContext;
	try {
		for (const handler of h.handlers.get("session_start") ?? []) await handler({ reason: "startup" }, statusCtx);
		const started = await h.tool("herder_run", { action: "start", goal: "add a greeting to the CLI" });
		const run = openRun(fixture.commonDir, started.details.runId);
		writeFileSync(run.paths.goal, VALID_GOAL);
		await expect(h.tool("herder_run", { action: "approve_goal" })).resolves.toMatchObject({ details: { approved: true } });

		const runtime = h.runtime();
		await h.tool("herder_workflow", { mode: "run", script: "return 1" });
		const progress = runtime.launchProgress!;
		progress.activity({ key: "a", task: "T1", label: "a very long step description repeated repeatedly", stage: "gate unit", state: "running" });
		progress.activity({ key: "b", task: "T2", label: "another very long step description repeated repeatedly", state: "running" });
		progress.log("ready");
		progress.phase("next phase");
		let releaseCheck!: () => void;
		const checkGate = new Promise<void>((resolve) => { releaseCheck = resolve; });
		vi.spyOn(runtime, "check").mockImplementation(async (_request, _signal, report) => { report?.("checking unit"); await checkGate; return []; });
		const check = h.tool("herder_check", {});
		try {
			await until(() => (h.statuses.get(STATUS_KEY) ?? "").includes("checking unit"));
			const active = h.statuses.get(STATUS_KEY) ?? "";
			expect(active).toContain("checking unit");
			expect(active).toContain("2 steps");
			expect(active).toContain("gate unit");
			expect(active).toContain("log: ready");
		} finally {
			releaseCheck();
			await check;
			runtime.launches[0]!.settle();
			await until(() => !(h.statuses.get(STATUS_KEY) ?? "").includes("2 steps"));
		}
		expect(h.statuses.get(STATUS_KEY)).not.toContain("log: ready");

		const originalVerify = runtime.verify.bind(runtime);
		const gate = new Promise<void>((resolve) => { releaseVerify = resolve; });
		let signalStarted!: () => void;
		const startedVerify = new Promise<void>((resolve) => { signalStarted = resolve; });
		vi.spyOn(runtime, "verify").mockImplementation(async () => {
			const result = originalVerify();
			signalStarted();
			await gate;
			return result;
		});
		h.ctx.ui.setStatus("autoresearch", "research 2/5");
		const pending: Promise<unknown> = h.tool("herder_verify", {});
		verification = pending;
		await Promise.race([startedVerify, pending.then(() => { throw new Error("Verification settled before the gate opened"); })]);
		expect(runtime.calls.at(-1)).toEqual(["verify"]);
		expect.soft(h.statuses.get(STATUS_KEY)).toMatch(/verif/i);
		expect(h.statuses.get("autoresearch")).toBe("research 2/5");

		releaseVerify();
		await expect(pending).resolves.toMatchObject({ details: { verdict: "met" } });
		const readyStatus = h.statuses.get(STATUS_KEY) ?? "";
		expect(readyStatus).toMatch(/herder/i);
		expect(readyStatus).not.toMatch(/verif/i);

		await h.shutdown();
		expect(h.statuses.has(STATUS_KEY)).toBe(false);
		expect(h.statuses.get("autoresearch")).toBe("research 2/5");
	} finally {
		releaseVerify();
		if (verification) await Promise.allSettled([verification]);
		await h.shutdown();
		fixture.cleanup();
	}
});
