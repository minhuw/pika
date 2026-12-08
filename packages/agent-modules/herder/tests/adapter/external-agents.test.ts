import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_AGENTS, externalAgents, StepAgents, type ExternalAgent, type ExternalAgentRegistry } from "../../src/adapter/external-agents.ts";
import { EXTERNAL_AGENT_TTL_MS } from "../../src/config.ts";
import { useGitFixtures } from "../support/git-fixture.ts";
import { withGlobalKey } from "../support/helpers.ts";
import { openAdapter, startAndApprove, type HarnessOptions } from "./harness.ts";

const SCOPE = { ownerSessionId: "session-a", runId: "run-1", launch: 2 }, ID = "herder:run-1:impl-0:1@100";
const session = (id = "gpt-x") => ({ model: { id }, thinkingLevel: "high" });
const running = (extra: object = {}) => ({ key: "impl-0", label: "implement", task: "T1", state: "running" as const, role: "worker", prompt: "\n  Implement the parser.\nDetails follow.", attempt: 1, startedAt: 100, ...extra });
const tracked: StepAgents[] = [];
afterEach(() => { for (const a of tracked.splice(0)) a.clear(); vi.useRealTimers(); });

function makeAgents(now?: () => number) {
	const seen: string[] = [], reg: ExternalAgentRegistry & { seen: string[] } = { agents: new Map(), listeners: new Set([(id: string) => seen.push(id)]), seen };
	const agents = new StepAgents({ registry: reg, ...(now && { now }) });
	tracked.push(agents);
	const start = (extra: object = {}, scope: typeof SCOPE | Omit<typeof SCOPE, "launch"> = SCOPE) => agents.update(running(extra), scope as typeof SCOPE);
	const settle = (status?: "ok" | "no_changes" | "failed" | "stopped" | "gate_failed", key = "impl-0", label = "implement") => agents.update({ key, label, state: "settled", ...(status && { status }) }, SCOPE);
	return { reg, agents, start, settle, summary: () => [...reg.agents.values()].map((a) => [a.id, a.status]) };
}

describe("externalAgents and StepAgents", () => {
	it("creates global registry once and manages session lifecycle, attempts, and reruns", async () => {
		await withGlobalKey(EXTERNAL_AGENTS, undefined, () => {
			const first = externalAgents();
			expect([(globalThis as Record<symbol, unknown>)[Symbol.for("pi-extensions.external-agents")], externalAgents(), first.agents instanceof Map, first.listeners instanceof Set]).toEqual([first, first, true, true]);
		});
		const { reg, start, settle } = makeAgents(() => 500), live = session();
		start(); expect(reg.agents.size).toBe(0);
		start({ session: live });
		expect(reg.agents.get(ID)).toEqual<ExternalAgent>({
			id: ID, source: "herder", ownerSessionId: "session-a", group: "Herder run-1 · launch 2", name: "T1 · implement", role: "worker",
			description: "Implement the parser.", model: "gpt-x", thinking: "high", status: "running", startedAt: 100, session: live as never,
		});
		start();
		expect([reg.agents.get(ID)?.status, reg.agents.get(ID)?.model, reg.agents.get(ID)?.session]).toEqual(["running", "gpt-x", undefined]);
		settle("gate_failed");
		expect([reg.agents.get(ID), reg.seen]).toMatchObject([{ status: "failed", completedAt: 500 }, [ID, ID, ID]]);

		const retry = makeAgents();
		retry.start({ session: session() }); retry.start({ attempt: 2, startedAt: 200 });
		expect([retry.reg.agents.get(ID)!.status, retry.reg.agents.size]).toEqual(["failed", 1]);
		retry.start({ attempt: 2, startedAt: 200, session: session("other") }); retry.settle("ok");
		expect([retry.reg.agents.get(ID)!.status, retry.reg.agents.get("herder:run-1:impl-0:2@200")]).toMatchObject(["failed", { status: "completed", model: "other", startedAt: 200 }]);

		const rerun = makeAgents();
		rerun.start({ session: session() }); rerun.settle("failed"); rerun.start({ startedAt: 300 });
		expect(rerun.summary()).toEqual([[ID, "failed"]]);
		rerun.start({ startedAt: 300, session: session() });
		expect(rerun.summary()).toEqual([[ID, "failed"], ["herder:run-1:impl-0:1@300", "running"]]);
	});

	it.each([["ok", "completed"], ["no_changes", "completed"], ["failed", "failed"], ["stopped", "stopped"], [undefined, "stopped"]] as const)(
		"maps settled status %s to %s", (status, expected) => {
			const { reg, start, settle } = makeAgents();
			start({ session: session() }); settle(status);
			expect(reg.agents.get(ID)!.status).toBe(expected);
		},
	);

	it("removes finished entries after TTL with one timer, clear keeps others, and throwing listeners are isolated", () => {
		vi.useFakeTimers();
		const { reg, agents, start, settle } = makeAgents(Date.now), after: string[] = [];
		reg.agents.set("subagents:other", { id: "subagents:other", source: "other", name: "x", role: "worker", status: "running", startedAt: 0 });
		reg.listeners.add(() => { throw new Error("boom"); });
		reg.listeners.add((id) => after.push(id));
		expect(() => start({ session: session() })).not.toThrow();
		expect(after).toEqual([ID]);
		settle("ok");
		vi.advanceTimersByTime(EXTERNAL_AGENT_TTL_MS / 2);
		start({ key: "review-0", session: session() }, { ...SCOPE, launch: undefined });
		expect(reg.agents.get("herder:run-1:review-0:1@100")!.group).toBe("Herder run-1");
		settle("ok", "review-0", "review");
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(EXTERNAL_AGENT_TTL_MS / 2);
		expect([...reg.agents.keys()]).toEqual(["subagents:other", "herder:run-1:review-0:1@100"]);
		vi.advanceTimersByTime(EXTERNAL_AGENT_TTL_MS / 2);
		expect([[...reg.agents.keys()], vi.getTimerCount()]).toEqual([["subagents:other"], 0]);
		start({ key: "late", session: session() }); agents.clear();
		expect([[...reg.agents.keys()], vi.getTimerCount()]).toEqual([["subagents:other"], 0]);
	});
});

describe("the adapter's external agents", () => {
	const fixtures = useGitFixtures();
	async function launched(options?: HarnessOptions["options"]) {
		const { fixture, h } = openAdapter(fixtures, options ? { options } : {}), { run } = await startAndApprove(h, fixture);
		await h.tool("herder_workflow", { mode: "run", script: "return 1" });
		h.runtime().env.onActivity(running({ session: session() }));
		return { h, run, mine: () => [...externalAgents().agents.values()].filter((a) => a.id.startsWith(`herder:${run.runId}:`)) };
	}

	it.each(["abort", "shutdown"] as const)("publishes launch steps and removes them on %s", async (how) => {
		const { h, run, mine } = await launched();
		expect(mine()).toEqual([expect.objectContaining({ ownerSessionId: "session-a", group: `Herder ${run.runId} · launch 1`, name: "T1 · implement", status: "running" })]);
		await (how === "abort" ? h.command("abort") : h.shutdown());
		expect(mine()).toEqual([]);
	});

	it("removes them when the lock is lost, and later reports from the stopping steps do not bring them back", async () => {
		const { h, run, mine } = await launched({ heartbeatMs: 15 }), now = new Date().toISOString();
		expect(mine()).toHaveLength(1);
		writeFileSync(run.paths.lock, `${JSON.stringify({ pid: process.pid + 1, host: "elsewhere", startedAt: now, heartbeatAt: now, sessionId: "session-z#00000000" })}\n`);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect([h.runtime().launches[0]!.stopped, mine()]).toEqual(["run lock lost", []]);
		h.runtime().env.onActivity(running({ session: session() }));
		expect(mine()).toEqual([]);
	});
});
