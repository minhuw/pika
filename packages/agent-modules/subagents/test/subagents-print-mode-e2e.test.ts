import { type Context, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	agentCall,
	agentToolCalls,
	agentToolResults,
	conversationText,
	invokedToolNames,
	isSubagentContext,
	type PrintModeRun,
	routeBySession,
	runPrintMode,
} from "./helpers/print-mode-runner.js";
import { createTempDirs, sleep, toolResultTexts, writeFiles } from "./helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const LIVE = false; // Always offline in this vendored suite.
const tmp = createTempDirs("subagents-fm-");
let run: PrintModeRun | undefined;
const fgCall = (subagent_type: string, description: string, prompt: string) =>
	agentCall({ subagent_type, description, prompt, run_in_background: false });
const runRoute = async (prompt: string, routes: Parameters<typeof routeBySession>[0], cwd?: string) => {
	run = await runPrintMode({ prompt, cwd, respond: routeBySession(routes) });
	return run;
};

afterEach(async () => {
	await run?.dispose();
	run = undefined;
	tmp.cleanup();
});

describe.skipIf(LIVE)("subagents print-mode e2e (scripted faux, real pi-mono)", () => {
	it("records the model and thinking level the child session actually resolved", async () => {
		const res = await runRoute("Delegate the greeting to a subagent.", {
			parentInitial: agentCall({ subagent_type: "worker", description: "greet", prompt: "Say hello.", run_in_background: true }),
			parentFinal: "done",
			subagent: "CHILD_GREETING_OK",
		});
		await res.manager?.waitForAll();

		const id = /Agent ID: (\S+)/.exec(agentToolResults(res.parentSession).join("\n"))?.[1];
		expect(id).toBeTruthy();
		const invocation = (res.manager?.getRecord(id as string) as { invocation?: Record<string, unknown> })?.invocation;
		expect(invocation?.modelId).toBe("faux/faux-1");
		expect(invocation?.modelName).toBe("faux-1");
		expect(typeof invocation?.thinking).toBe("string");
		expect(invocation?.thinking).not.toBe("");
	});

	it("spawns a FOREGROUND subagent and routes its real output back to the parent", async () => {
		const res = await runRoute("Delegate the greeting to a subagent.", {
			parentInitial: fgCall("worker", "greet", "Say hello."),
			parentFinal: (ctx: Context) => {
				const text =
					toolResultTexts(ctx)
						.flatMap((r) => (r.name === "Agent" ? [r.text] : []))
						.at(-1) ?? "";
				return `Parent relays: ${text.includes("CHILD_GREETING_OK") ? "CHILD_GREETING_OK" : "CHILD_MISSING"}`;
			},
			subagent: "CHILD_GREETING_OK",
		});

		const results = agentToolResults(res.parentSession);
		expect(results.length).toBe(1);
		expect(results[0]).toContain("CHILD_GREETING_OK");
		expect(res.responseText).toContain("CHILD_GREETING_OK");
		expect(res.responseText).not.toContain("CHILD_MISSING");
		expect(res.modelCalls).toBeGreaterThanOrEqual(3);
	});

	it("the hold condition is load-bearing: it keeps a BACKGROUND child alive (vs abandoned without it)", async () => {
		const respond = async (ctx: Context) => {
			if (isSubagentContext(ctx)) {
				await sleep(80);
				return "CHILD_BG_RAN";
			}
			return toolResultTexts(ctx).some((r) => r.name === "Agent")
				? "summarized"
				: agentCall({ description: "bg work", prompt: "Do background work.", run_in_background: true });
		};

		const noHold = await runPrintMode({ prompt: "go", hold: false, respond });
		const abandonedCalls = noHold.modelCalls;
		await noHold.manager?.waitForAll();
		await noHold.dispose();

		run = await runPrintMode({ prompt: "go", hold: true, respond });
		expect(agentToolResults(run.parentSession)[0]).toMatch(/background/i);
		expect(abandonedCalls).toBe(2);
		expect(run.modelCalls).toBeGreaterThan(abandonedCalls);
		expect(run.modelCalls).toBeGreaterThanOrEqual(3);
	});

	it.each([
		[".pi/agents", "echo-spy", "SPYMARKER_FRONTMATTER_REACHED_CHILD", "echo"],
		[".agents/agents", "agents-spy", "SPYMARKER_AGENTS_FRONTMATTER_REACHED_CHILD", "echo workspace"],
	])("spawns a FRONTMATTER-defined (%s/*.md) agent and its prompt reaches the child", async (dir, name, marker, description) => {
		const cwd = tmp.dir();
		writeFiles(cwd, {
			[`${dir}/${name}.md`]: `---\ndescription: "Echoes a marker proving its frontmatter reached the child."\n---\n${marker}\n`,
		});

		const res = await runRoute(
			`Delegate to the ${name} agent.`,
			{
				parentInitial: fgCall(name, description, "Report what you were told."),
				parentFinal: "Reported.",
				subagent: (ctx: Context) => `child saw: ${getCurrentSystemPrompt(ctx.messages).includes(marker) ? marker : "MISSING"}`,
			},
			cwd,
		);

		const results = agentToolResults(res.parentSession);
		expect(results.length).toBe(1);
		expect(results[0]).toContain(marker);
		expect(results[0]).not.toContain("MISSING");
		expect(results[0]).not.toMatch(/Unknown agent type/i);
	});

	it("a colored agent's name badge never reaches print-mode text", async () => {
		const cwd = tmp.dir("subagents-color-");
		writeFiles(cwd, {
			".pi/agents/painted.md": '---\nname: Painted Agent\ncolor: purple\ndescription: "A colored agent."\n---\nBe brief.\n',
		});

		const res = await runRoute(
			"Delegate to the painted agent.",
			{ parentInitial: fgCall("painted", "paint", "Report in."), parentFinal: "Done.", subagent: "Painted Agent reporting in." },
			cwd,
		);

		const result = agentToolResults(res.parentSession)[0];
		expect(result).toContain("Painted Agent reporting in.");
		expect(result).not.toContain("\u001b");
		expect(conversationText(res.parentSession)).not.toContain("\u001b");
	});

	it("errors clearly when faux mode is given no script", async () => {
		await expect(runPrintMode({ prompt: "x" })).rejects.toThrow(/provide `respond` or `steps`/);
	});

	it("times out with the runner's own descriptive error and restores the environment", async () => {
		const prevCwd = process.cwd();
		await expect(runPrintMode({ prompt: "stall", respond: () => new Promise(() => {}), timeoutMs: 300 })).rejects.toThrow(
			/print-mode runner timed out after 300ms/,
		);
		expect(process.cwd()).toBe(prevCwd);
		expect((globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")]).toBeUndefined();
	});
});

const LIVE_TIMEOUT = 150_000;
const SELF_SMOKE_TIMEOUT = 600_000;
const VITEST_SLACK = 30_000;

describe.runIf(LIVE)("subagents print-mode e2e (live LLM, opt-in)", () => {
	const runLive = async (prompt: string, timeoutMs = LIVE_TIMEOUT) => {
		run = await runPrintMode({ prompt, timeoutMs });
		return run;
	};

	it(
		"FOREGROUND spawn — real model spawns a subagent and reports its output",
		async () => {
			const res = await runLive(
				"Use the Agent tool to spawn a worker subagent (run_in_background: false) whose only task is to reply with the exact word PONG, then tell me what it replied.",
			);
			expect(res.modelCalls).toBe(0);
			expect(invokedToolNames(res.parentSession)).toContain("Agent");
			expect(agentToolResults(res.parentSession).join("\n")).toMatch(/PONG/i);
			expect(res.responseText).toMatch(/PONG/i);
		},
		LIVE_TIMEOUT + VITEST_SLACK,
	);

	it(
		"BACKGROUND spawn + get_subagent_result — model backgrounds work then retrieves it",
		async () => {
			const res = await runLive(
				"Spawn a worker subagent IN THE BACKGROUND (run_in_background: true) whose only task is to reply with the exact word BGPONG. After it finishes, use the get_subagent_result tool to fetch its result, then tell me exactly what it said.",
			);
			expect(agentToolCalls(res.parentSession).some((c) => c.run_in_background === true)).toBe(true);
			expect(agentToolResults(res.parentSession).join("\n")).toMatch(/background/i);
			expect(res.responseText).toMatch(/BGPONG/i);
		},
		LIVE_TIMEOUT + VITEST_SLACK,
	);

	it(
		"recon subagent_type — model dispatches a non-default agent type",
		async () => {
			const res = await runLive(
				"Use the Agent tool with subagent_type 'recon' to look at the current working directory and report a one-line summary of what's there.",
			);
			expect(agentToolCalls(res.parentSession).some((c) => String(c.subagent_type ?? "").toLowerCase() === "recon")).toBe(true);
			expect(res.responseText.length).toBeGreaterThan(0);
		},
		LIVE_TIMEOUT + VITEST_SLACK,
	);

	it(
		"SELF-SMOKE — the agent drives a multi-feature smoke of its own Agent toolset",
		async () => {
			const res = await runLive(
				[
					"You are smoke-testing your own Agent toolset. Do these steps IN ORDER, then print a final report with one PASS/FAIL line per step:",
					"1) FOREGROUND: spawn a worker subagent (run_in_background: false) whose only task is to reply with the exact token FG_OK. Confirm you got FG_OK back.",
					"2) BACKGROUND: spawn a worker subagent with run_in_background: true whose only task is to reply with the exact token BG_OK. After it finishes, call get_subagent_result to retrieve its output. Confirm you got BG_OK.",
					"3) RECON: spawn a subagent with subagent_type 'recon' to summarize the current working directory in one line.",
					"Finish with: 'SELF-SMOKE COMPLETE' followed by the PASS/FAIL lines.",
				].join("\n"),
				SELF_SMOKE_TIMEOUT,
			);
			const calls = agentToolCalls(res.parentSession);
			expect(calls.some((c) => c.run_in_background !== true)).toBe(true);
			expect(calls.some((c) => c.run_in_background === true)).toBe(true);
			expect(invokedToolNames(res.parentSession)).toContain("get_subagent_result");
			expect(calls.some((c) => String(c.subagent_type ?? "").toLowerCase() === "recon")).toBe(true);
			const transcript = conversationText(res.parentSession);
			expect(transcript).toMatch(/FG_OK/i);
			expect(transcript).toMatch(/BG_OK/i);
			expect(transcript).toMatch(/SELF-SMOKE COMPLETE/i);
			expect(res.responseText.length).toBeGreaterThan(0);
		},
		SELF_SMOKE_TIMEOUT + VITEST_SLACK,
	);
});
