import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { encodeCwd } from "../src/output-file.js";
import { agentCall, type FauxReply, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";
import { createTempDirs, findFilesBySuffix, firstUserText, toolResultTexts, writeAgentFiles } from "./helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const WORKER_MARKER = "WORKER-REACHED-THE-TOP";
const lastAgentResult = (ctx: Context) =>
	toolResultTexts(ctx)
		.flatMap((r) => (r.name === "Agent" ? [r.text] : []))
		.at(-1);
const callOrchestrator = () =>
	agentCall({ subagent_type: "orchestrator", description: "delegate", prompt: "Delegate this downward.", run_in_background: false });
const AGENTS = {
	orchestrator:
		"---\ndescription: Delegating orchestrator\ntools: read\nextensions: false\nallowed_subagents: worker\n---\nDelegate to worker.\n",
	worker: "---\ndescription: Leaf worker\ntools: read\nextensions: false\n---\nDo the work.\n",
};

describe("nested delegation e2e (real pi-mono, faux model)", () => {
	const tmp = createTempDirs("nested-e2e-");
	let run: PrintModeRun | undefined;

	afterEach(async () => {
		await run?.dispose();
		run = undefined;
		tmp.cleanup();
	});

	async function runNested(cwd: string, respond: (context: Context) => FauxReply): Promise<PrintModeRun> {
		writeAgentFiles(cwd, AGENTS);
		run = await runPrintMode({
			prompt: "Delegate the work.",
			cwd,
			respond,
			live: false,
			beforeRun: () => registerAgents(loadCustomAgents(cwd)),
		});
		return run;
	}

	it("a child with allowed_subagents spawns its own child, and the output travels back up", async () => {
		const toolsSeen = new Map<string, string[]>();
		const res = await runNested(tmp.dir(), (context) => {
			const text = firstUserText(context);
			const names = getCurrentTools(context.messages).map((t) => t.name);
			if (text.includes("Do the leaf work")) {
				toolsSeen.set("worker", names);
				return WORKER_MARKER;
			}
			if (text.includes("Delegate this downward")) {
				toolsSeen.set("orchestrator", names);
				const inner = lastAgentResult(context);
				return inner !== undefined
					? `orchestrator saw: ${inner}`
					: agentCall({ subagent_type: "worker", description: "leaf work", prompt: "Do the leaf work." });
			}
			toolsSeen.set("parent", names);
			const inner = lastAgentResult(context);
			return inner !== undefined ? `parent saw: ${inner}` : callOrchestrator();
		});

		expect(toolsSeen.get("orchestrator")).toContain("Agent");
		expect(toolsSeen.get("orchestrator")).toContain("get_subagent_result");
		expect(toolsSeen.get("orchestrator")).toContain("steer_subagent");
		expect(toolsSeen.get("worker")).toBeDefined();
		expect(toolsSeen.get("worker")).not.toContain("Agent");
		expect(res.responseText).toContain(WORKER_MARKER);
	});

	it("backgrounds a nested child, polls it by id, and streams its transcript", async () => {
		const cwd = tmp.dir("nested-e2e-bg-");
		const transcriptRoot = join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`, encodeCwd(cwd));
		rmSync(transcriptRoot, { recursive: true, force: true });

		try {
			const res = await runNested(cwd, (context) => {
				const text = firstUserText(context);
				if (text.includes("Do the leaf work")) return WORKER_MARKER;
				if (text.includes("Delegate this downward")) {
					const results = toolResultTexts(context);
					const polled = results.find((r) => r.name === "get_subagent_result")?.text;
					if (polled !== undefined) return `orchestrator polled: ${polled}`;
					const spawned = results.find((r) => r.name === "Agent")?.text ?? "";
					if (spawned) {
						const id = /Agent ID:\s*(\S+)/.exec(spawned)?.[1];
						expect(id).toBeTruthy();
						return fauxToolCall("get_subagent_result", { agent_id: id!, wait: true });
					}
					return agentCall({ subagent_type: "worker", description: "leaf work", prompt: "Do the leaf work.", run_in_background: true });
				}
				return toolResultTexts(context).some((r) => r.name === "Agent") ? "parent done" : callOrchestrator();
			});

			const orchestratorResult = toolResultTexts(res.parentSession as any)
				.map((r) => r.text)
				.join("\n");
			expect(orchestratorResult).toContain("orchestrator polled");
			expect(orchestratorResult).toContain(WORKER_MARKER);

			// Identify the worker's own transcript by the seeded prompt on line 0 (not by marker/args in orchestrator).
			const workerTranscript = findFilesBySuffix(transcriptRoot, ".output")
				.map((f) => readFileSync(f, "utf-8"))
				.find((t) => (JSON.parse(t.split("\n")[0]) as { message?: { content?: unknown } }).message?.content === "Do the leaf work.");
			expect(workerTranscript).toBeDefined();
			expect(workerTranscript).toContain(WORKER_MARKER);
		} finally {
			rmSync(transcriptRoot, { recursive: true, force: true });
		}
	});
});
