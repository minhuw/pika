import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { STATUS_KEY } from "../../src/config.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { deferred, until } from "../support/helpers.ts";
import { openAdapter, startAndApprove } from "./harness.ts";

const fixtures = useGitFixtures();

it("publishes live Herder check and verification status beside other statuses and clears it on shutdown", async () => {
	const { fixture, h } = openAdapter(fixtures), verifyGate = deferred(), verifyStarted = deferred();
	let verification: Promise<unknown> | undefined;
	const status = () => h.statuses.get(STATUS_KEY) ?? "";
	const statusCtx = {
		...h.ctx, mode: "tui", model: { id: "test-model", provider: "test", reasoning: false }, isIdle: () => true, hasPendingMessages: () => false,
		getContextUsage: () => ({ percent: 25, tokens: 2500, contextWindow: 10_000 }),
		sessionManager: { ...h.ctx.sessionManager, getEntries: () => [], getLeafId: () => "leaf", getBranch: () => [] },
	} as unknown as ExtensionContext;
	try {
		for (const handler of h.handlers.get("session_start") ?? []) await handler({ reason: "startup" }, statusCtx);
		await startAndApprove(h, fixture, { viaTool: true });
		const runtime = h.runtime(), checkGate = deferred();
		await h.tool("herder_workflow", { mode: "run", script: "return 1" });
		const p = runtime.launchProgress!;
		p.activity({ key: "a", task: "T1", label: "a very long step description repeated repeatedly", stage: "gate unit", state: "running" });
		p.activity({ key: "b", task: "T2", label: "another very long step description repeated repeatedly", state: "running" });
		p.log("ready"); p.phase("next phase");
		vi.spyOn(runtime, "check").mockImplementation(async (_req, _sig, report) => { report?.("checking unit"); await checkGate.promise; return []; });
		const check = h.tool("herder_check", {});
		try {
			await until(() => status().includes("checking unit"));
			for (const part of ["checking unit", "2 steps", "gate unit", "log: ready"]) expect(status()).toContain(part);
		} finally {
			checkGate.resolve(); await check; runtime.launches[0]!.settle();
			await until(() => !status().includes("2 steps"));
		}
		expect(status()).not.toContain("log: ready");
		const origVerify = runtime.verify.bind(runtime);
		vi.spyOn(runtime, "verify").mockImplementation(async () => { const res = origVerify(); verifyStarted.resolve(); await verifyGate.promise; return res; });
		h.ctx.ui.setStatus("autoresearch", "research 2/5");
		const pending: Promise<unknown> = (verification = h.tool("herder_verify", {}));
		await Promise.race([verifyStarted.promise, pending.then(() => { throw new Error("Verification settled before the gate opened"); })]);
		expect([runtime.calls.at(-1), h.statuses.get("autoresearch")]).toEqual([["verify"], "research 2/5"]);
		expect.soft(h.statuses.get(STATUS_KEY)).toMatch(/verif/i);
		verifyGate.resolve();
		await expect(pending).resolves.toMatchObject({ details: { verdict: "met" } });
		expect(status()).toMatch(/herder/i);
		expect(status()).not.toMatch(/verif/i);
		await h.shutdown();
		expect([h.statuses.has(STATUS_KEY), h.statuses.get("autoresearch")]).toEqual([false, "research 2/5"]);
	} finally { verifyGate.resolve(); if (verification) await Promise.allSettled([verification]); }
});
