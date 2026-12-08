import type { Context } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentCall, agentToolResults, isSubagentContext, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";
import { createTempEnv } from "./helpers/suite-a-fixtures.js";

vi.setConfig({ testTimeout: 60_000 });

const CHILD_HOLD_MS = 120;

describe("maxConcurrentForeground e2e (real pi agent loop)", () => {
	let run: PrintModeRun | undefined;
	let env: ReturnType<typeof createTempEnv> | undefined;

	afterEach(async () => {
		await run?.dispose();
		run = undefined;
		env?.restore();
		env = undefined;
	});

	async function twoBlockingAgents(settings: Record<string, unknown>) {
		env = createTempEnv("pi-fgconc-e2e-");
		env.writeFiles({ ".pi/subagents.json": JSON.stringify({ outputTranscript: false, ...settings }) });
		let inFlight = 0;
		let maxInFlight = 0;
		const order: string[] = [];

		run = await runPrintMode({
			prompt: "Delegate two independent jobs and report both.",
			cwd: env.dir,
			live: false,
			respond: async (context: Context) => {
				if (!isSubagentContext(context)) {
					if (context.messages.some((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent")) {
						return "Both jobs are done.";
					}
					return [
						agentCall({ prompt: "JOB-ALPHA", description: "alpha", run_in_background: false }),
						agentCall({ prompt: "JOB-BETA", description: "beta", run_in_background: false }),
					];
				}
				const label = JSON.stringify(context.messages).includes("JOB-ALPHA") ? "alpha" : "beta";
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				order.push(`start:${label}`);
				await new Promise((r) => setTimeout(r, CHILD_HOLD_MS));
				order.push(`end:${label}`);
				inFlight--;
				return `${label.toUpperCase()}-RESULT`;
			},
		});
		return { maxInFlight, order };
	}

	it.each([
		["serializes two blocking Agent calls when limit is 1", 1],
		["runs them concurrently when limit is 0 (control)", 0],
	])("%s", async (_label, limit) => {
		const { maxInFlight, order } = await twoBlockingAgents({ maxConcurrentForeground: limit });
		expect(maxInFlight).toBe(limit === 1 ? 1 : 2);
		if (limit === 1) {
			expect(order).toHaveLength(4);
			expect(order[1]).toBe(order[0].replace("start:", "end:"));
			expect(run!.responseText).toContain("Both jobs are done.");
		} else {
			expect(order.slice(0, 2).every((e) => e.startsWith("start:"))).toBe(true);
		}
		const results = agentToolResults(run!.parentSession).join("\n");
		expect(results).toContain("ALPHA-RESULT");
		expect(results).toContain("BETA-RESULT");
	});
});
