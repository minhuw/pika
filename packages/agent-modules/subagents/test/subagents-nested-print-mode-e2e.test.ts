import { type Context, fauxToolCall, getCurrentSystemPrompt, getCurrentTools, type Tool } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { agentCall, type FauxResponder, invokedToolNames, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";
import { createTempDirs, deferred, firstUserText, isPending, sleep, toolResultTexts, writeAgentFile } from "./helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const NESTED_TOOLS = ["Agent", "get_subagent_result", "steer_subagent"];
const tools = (ctx: Context) => getCurrentTools(ctx.messages).map((t) => t.name);
const resultsOf = (ctx: Context, name: string) => toolResultTexts(ctx).flatMap((r) => (r.name === name ? [r.text] : []));
const lastResult = (ctx: Context, name: string) => resultsOf(ctx, name).at(-1) ?? "";
const nestedToolsIn = (names: string[] | undefined) => (names ?? []).filter((n) => NESTED_TOOLS.includes(n));
const spawn = (type: string, prompt: string, bg = false, desc = prompt, id?: string) =>
	agentCall({ subagent_type: type, description: desc, prompt, run_in_background: bg }, id ? { id } : undefined);
const delegateOnce = (ctx: Context, type: string, prompt: string, desc: string) =>
	resultsOf(ctx, "Agent").length === 0 ? spawn(type, prompt, false, desc) : lastResult(ctx, "Agent");
const getResult = (agent_id: string, id: string, wait?: boolean) =>
	fauxToolCall("get_subagent_result", wait ? { agent_id, wait } : { agent_id }, { id });

function extractId(text: string, label: string): string {
	const id = text.match(/Agent ID: ([^\s]+)/)?.[1];
	if (!id) throw new Error(`No ${label} ID in: ${text}`);
	return id;
}

async function waitForChildReady(ready: Promise<void>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			ready,
			new Promise<never>((_, rej) => {
				timer = setTimeout(() => rej(new Error(`Nested child did not enter its deferred response within ${ms}ms`)), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

describe("PR #164 nested agents through the real print-mode boundary", () => {
	const tmp = createTempDirs("subagents-nested-e2e-");
	let run: PrintModeRun | undefined;

	afterEach(async () => {
		await run?.dispose();
		run = undefined;
		tmp.cleanup();
	});

	async function runWithAgents(
		agents: Record<string, string>,
		respond: FauxResponder,
		options: { prompt: string; maxModelCalls?: number; hold?: boolean } = { prompt: "root" },
	): Promise<PrintModeRun> {
		const cwd = tmp.dir();
		for (const [name, fm] of Object.entries(agents)) writeAgentFile(cwd, name, `---\ndescription: ${name}\n${fm}---\n${name} agent\n`);
		run = await runPrintMode({ ...options, cwd, respond, live: false, beforeRun: () => registerAgents(loadCustomAgents(cwd)) });
		return run;
	}

	it("does not inject nested orchestration tools into a custom agent by default", async () => {
		const observed = new Map<string, string[]>();
		const res = await runWithAgents(
			{ plain: "" },
			(ctx) => {
				const route = firstUserText(ctx);
				if (route !== "plain-child") return delegateOnce(ctx, "plain", "plain-child", "plain child");
				observed.set(route, tools(ctx));
				return "PLAIN_CHILD_RESULT";
			},
			{ prompt: "root-default" },
		);

		expect(res.responseText).toContain("PLAIN_CHILD_RESULT");
		expect(observed.get("plain-child")).toBeDefined();
		expect(nestedToolsIn(observed.get("plain-child"))).toEqual([]);
	});

	it("lets the built-in worker delegate to recon only, and recon not at all", async () => {
		const observed = new Map<string, string[]>();
		let workerAgentTool: Tool | undefined;
		let workerPrompt = "";
		let workerResults: string[] = [];
		const routes = new Set<string>();
		const res = await runWithAgents(
			{},
			(ctx) => {
				const route = firstUserText(ctx);
				routes.add(route);
				if (route === "explore-child") {
					observed.set(route, tools(ctx));
					return "explore-child done";
				}
				if (route === "worker-child") {
					observed.set(route, tools(ctx));
					workerAgentTool = getCurrentTools(ctx.messages).find((t) => t.name === "Agent");
					workerPrompt = getCurrentSystemPrompt(ctx.messages);
					const attempts = resultsOf(ctx, "Agent");
					const next = ["worker", "council-caspar", "recon"][attempts.length];
					if (next) return spawn(next, next === "recon" ? "explore-child" : `${next}-nested`, false, `try ${next}`, `nested-${next}`);
					workerResults = attempts;
					return "worker-child done";
				}
				return resultsOf(ctx, "Agent").length === 0 ? spawn("worker", "worker-child", false, "worker") : "root done";
			},
			{ prompt: "root-builtins", maxModelCalls: 16 },
		);

		expect(res.responseText).toContain("root done");
		expect(observed.get("worker-child")).toEqual(expect.arrayContaining(NESTED_TOOLS));
		expect(JSON.stringify(workerAgentTool?.parameters)).toContain("Available: recon.");
		expect(workerAgentTool?.parameters).not.toHaveProperty("properties.model");
		expect(workerPrompt).toContain("do not re-delegate your entire assignment");
		expect(workerResults).toHaveLength(3);
		expect(workerResults[0]).toContain('Nested agent type "worker" is not allowed for this parent. Allowed: recon.');
		expect(workerResults[1]).toContain('Unknown or disabled nested agent type: "council-caspar". Allowed: recon.');
		expect(workerResults[2]).toContain("explore-child done");
		expect(routes.has("worker-nested")).toBe(false);
		expect(routes.has("council-caspar-nested")).toBe(false);
		expect(observed.get("explore-child")).toBeDefined();
		expect(nestedToolsIn(observed.get("explore-child"))).toEqual([]);
	});

	it("strips nested tools at the depth cap instead of injecting always-failing ones", async () => {
		const observed = new Map<string, string[]>();
		const res = await runWithAgents(
			{ level_one: "allowed_subagents: level_two\n", level_two: "allowed_subagents: level_three\n", level_three: "" },
			(ctx) => {
				const route = firstUserText(ctx);
				observed.set(route, tools(ctx));
				if (route === "level_three-child") return "UNEXPECTED_LEVEL_THREE";
				if (route === "level_two-child") {
					const nested = nestedToolsIn(tools(ctx));
					return `AT_CAP tools=${nested.length === 0 ? "none" : nested.join(",")}`;
				}
				if (route === "level_one-child") return delegateOnce(ctx, "level_two", "level_two-child", "allowed level");
				return delegateOnce(ctx, "level_one", "level_one-child", "recursive chain");
			},
			{ prompt: "root-depth", maxModelCalls: 24 },
		);

		expect(res.responseText).toContain("AT_CAP tools=none");
		expect(observed.get("level_one-child")).toEqual(expect.arrayContaining(NESTED_TOOLS));
		expect(nestedToolsIn(observed.get("level_two-child"))).toEqual([]);
		expect(observed.has("level_three-child")).toBe(false);
	});

	it("holds a background child while it performs real nested delegation", async () => {
		const calls = new Map<string, number>();
		const res = await runWithAgents(
			{ background_delegator: "allowed_subagents: background_grandchild\n", background_grandchild: "" },
			async (ctx) => {
				const route = firstUserText(ctx);
				calls.set(route, (calls.get(route) ?? 0) + 1);
				if (route === "background-grandchild-child") {
					await sleep(50);
					return "BACKGROUND_NESTED_RESULT";
				}
				if (route === "background-delegator-child") {
					return delegateOnce(ctx, "background_grandchild", "background-grandchild-child", "nested foreground work");
				}
				const agents = resultsOf(ctx, "Agent");
				if (agents.length === 0) return spawn("background_delegator", "background-delegator-child", true, "background nested work");
				if (resultsOf(ctx, "get_subagent_result").length === 0) {
					return getResult(extractId(agents[0], "background agent"), "get-background-result", true);
				}
				return lastResult(ctx, "get_subagent_result");
			},
			{ prompt: "root-background", maxModelCalls: 24 },
		);

		expect(res.responseText).toContain("BACKGROUND_NESTED_RESULT");
		expect(calls.get("background-delegator-child")).toBe(2);
		expect(calls.get("background-grandchild-child")).toBe(1);
		expect(invokedToolNames(res.parentSession)).toContain("get_subagent_result");
	});

	it("keeps nested get and steer ownership-scoped to the calling parent", async () => {
		const probeResults: { get?: string; steer?: string } = {};
		let ownedChildBlocked = false;
		let nestedId = "";
		const [ownedChildReady, ownedChildRelease, ownerHold, ownerHoldingReady] = Array.from({ length: 4 }, () => deferred<void>());
		let waitForAll: Promise<void> | undefined;

		try {
			const res = await runWithAgents(
				{ owner: "allowed_subagents: owned_child\n", probe: "allowed_subagents: all\n", owned_child: "" },
				async (ctx) => {
					const route = firstUserText(ctx);
					if (route === "owned-child") {
						ownedChildBlocked = true;
						ownedChildReady.resolve();
						await ownedChildRelease.promise;
						return "OWNED_NESTED_RESULT";
					}
					if (route === "owner-child") {
						const agents = resultsOf(ctx, "Agent");
						if (agents.length === 0) return spawn("owned_child", "owned-child", true, "owned nested child");
						nestedId = extractId(agents[0], "nested");
						ownerHoldingReady.resolve();
						await ownerHold.promise;
						return `OWNER_NESTED_ID:${nestedId}`;
					}
					if (route === "probe-child") {
						await ownedChildReady.promise;
						await waitForChildReady(ownerHoldingReady.promise, 5_000);
						if (!nestedId) throw new Error("Owner never published a nested agent id");
						const gets = resultsOf(ctx, "get_subagent_result");
						if (gets.length === 0) return getResult(nestedId, "foreign-get");
						const steers = resultsOf(ctx, "steer_subagent");
						if (steers.length === 0) {
							return fauxToolCall("steer_subagent", { agent_id: nestedId, message: "foreign guidance" }, { id: "foreign-steer" });
						}
						probeResults.get = gets.at(-1);
						probeResults.steer = steers.at(-1);
						return "OWNERSHIP_PROBE_DONE";
					}
					const agents = resultsOf(ctx, "Agent");
					if (agents.length === 0) return spawn("owner", "owner-child", true, "nested record owner");
					if (agents.length === 1) return spawn("probe", "probe-child", true, "foreign ownership probe");
					if (resultsOf(ctx, "get_subagent_result").length === 0) return getResult(extractId(agents[1], "probe"), "await-probe", true);
					return lastResult(ctx, "get_subagent_result");
				},
				{ prompt: "root-ownership", maxModelCalls: 32, hold: false },
			);

			await waitForChildReady(ownedChildReady.promise, 5_000);
			expect(ownedChildBlocked).toBe(true);
			expect(res.manager).toBeDefined();
			const manager = res.manager;
			if (!manager) throw new Error("Print-mode manager was not published");
			expect(manager.hasRunning()).toBe(true);
			waitForAll = manager.waitForAll();
			expect(await isPending(waitForAll, 50)).toBe(true);

			expect(res.responseText).toContain("OWNERSHIP_PROBE_DONE");
			expect(probeResults.get).toBeDefined();
			expect(probeResults.steer).toBeDefined();
			expect(probeResults.get).toMatch(/^Nested agent not found or not owned by this parent:/i);
			expect(probeResults.steer).toMatch(/^Running nested agent not found or not owned by this parent:/i);
			expect(probeResults.get).not.toContain("OWNED_NESTED_RESULT");
			expect(probeResults.steer).not.toContain("Steering message sent");

			ownedChildRelease.resolve();
			ownerHold.resolve();
			await expect(waitForAll).resolves.toBeUndefined();
			expect(manager.hasRunning()).toBe(false);
		} finally {
			ownedChildRelease.resolve();
			ownerHold.resolve();
			if (waitForAll) await Promise.race([waitForAll, sleep(5_000)]);
		}
	});
});
