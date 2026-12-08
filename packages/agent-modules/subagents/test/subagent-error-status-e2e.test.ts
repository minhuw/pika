import { type Context, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	agentCall,
	agentToolResults,
	type FauxReply,
	type PrintModeRun,
	routeBySession,
	runPrintMode,
} from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 30_000 });

const FATAL = "invalid request: provider rejected the prompt";
const fatalTurn = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: FATAL });

describe("issue #144 — empty-error final turns must not be 'completed'", () => {
	let run: PrintModeRun | undefined;
	afterEach(async () => {
		await run?.dispose();
		run = undefined;
	});

	async function runErrorCase(description: string, subagent: (ctx: Context) => FauxReply): Promise<string> {
		run = await runPrintMode({
			prompt: "Delegate.",
			live: false,
			respond: routeBySession({
				parentInitial: agentCall({ run_in_background: false, description, prompt: "Do work." }),
				parentFinal: "parent done",
				subagent,
			}),
		});
		return agentToolResults(run.parentSession).at(-1) ?? "";
	}

	it("a run whose ONLY turn errors with no output is a failure, not an empty success", async () => {
		const toolResult = await runErrorCase("doomed", fatalTurn);
		expect(toolResult).toContain(FATAL);
		expect(toolResult).not.toContain("No output.");
	});

	it("an earlier turn's text must not mask a failed final turn as a fresh success", async () => {
		const toolResult = await runErrorCase("masked", (ctx) =>
			ctx.messages.some((m) => m.role === "toolResult")
				? fatalTurn()
				: fauxAssistantMessage([fauxText("EARLIER-PARTIAL-TEXT"), fauxToolCall("bash", { command: "echo hi" })]),
		);
		expect(toolResult).toContain(FATAL);
		expect(toolResult).toContain("Partial output before the failure:");
		expect(toolResult).toContain("EARLIER-PARTIAL-TEXT");
		expect(toolResult.indexOf(FATAL)).toBeLessThan(toolResult.indexOf("EARLIER-PARTIAL-TEXT"));
	});

	it("a pure empty-error run shows no 'partial output' section", async () => {
		const toolResult = await runErrorCase("empty", fatalTurn);
		expect(toolResult).toContain(FATAL);
		expect(toolResult).not.toContain("Partial output before the failure:");
	});
});
