import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, fauxText, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { encodeCwd } from "../../src/output-file.js";
import { readJournal } from "../../src/workflow/journal.js";
import { type FauxResponder, type PrintModeRun, runPrintMode, toolCallsNamed, toolResultsNamed } from "../helpers/print-mode-runner.js";
import { createTempDirs, findFilesBySuffix, waitFor, writeFiles, writeSubagentsSettings } from "../helpers/suite-b-fixtures.js";

const workflowCall = (script: string, id = "wf-call-1") => fauxToolCall("SubagentWorkflow", { script }, { id });
const asText = (ctx: { messages?: unknown[] }) => JSON.stringify(ctx.messages ?? []);
const isParentCtx = (ctx: Context) => getCurrentTools(ctx.messages).some((t) => t.name === "SubagentWorkflow");
const journalsFor = (cwd: string) =>
	findFilesBySuffix(join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`, encodeCwd(cwd)), ".workflow.jsonl");
const entriesFor = (cwd: string) => journalsFor(cwd).flatMap((p) => readJournal(p));

const tmp = createTempDirs("subagents-wf-e2e-");
let run: PrintModeRun | undefined;

afterEach(async () => {
	await run?.dispose();
	run = undefined;
	tmp.cleanup();
});

function workflowProject(): string {
	const dir = tmp.dir();
	writeSubagentsSettings(dir, { workflowsEnabled: true });
	return dir;
}

async function runOffline(cwd: string, prompt: string, respond: FauxResponder, maxModelCalls = 32): Promise<PrintModeRun> {
	run = await runPrintMode({ prompt, cwd, maxModelCalls, live: false, respond });
	return run;
}

describe("Workflow end to end", () => {
	it("runs a real script whose agents reach real sessions with the script's prompts", async () => {
		const script = [
			'export const meta = { name: "e2e-fanout", description: "spawn two agents", phases: [{ title: "Work" }] };',
			'phase("Work");',
			'const results = await parallel([() => agent("FIRST-TASK-MARKER", { label: "one" }), () => agent("SECOND-TASK-MARKER", { label: "two" })]);',
			'log("collected " + results.length); return results;',
		].join("\n");
		const childPrompts: string[] = [];
		const childSystemPrompts: string[] = [];
		const parentContexts: string[] = [];
		const cwd = workflowProject();

		const res = await runOffline(cwd, "run the workflow", (ctx) => {
			if (!isParentCtx(ctx)) {
				childPrompts.push(asText(ctx));
				childSystemPrompts.push(getCurrentSystemPrompt(ctx.messages));
				return ctx.messages.at(-1)?.role === "toolResult" ? fauxText("SUBAGENT-DONE") : fauxToolCall("ls", { path: "." });
			}
			parentContexts.push(asText(ctx));
			return asText(ctx).includes("Task ID") ? fauxText("workflow launched") : workflowCall(script);
		});

		expect(asText(res.parentSession as any)).toContain("Task ID");
		const sawBoth = await waitFor(
			() => childPrompts.some((p) => p.includes("FIRST-TASK-MARKER")) && childPrompts.some((p) => p.includes("SECOND-TASK-MARKER")),
		);
		expect(sawBoth, `child prompts seen: ${childPrompts.length}`).toBe(true);
		await res.manager?.waitForAll();

		const journals = journalsFor(cwd);
		expect(journals, "a real run must leave a journal beside its script").toHaveLength(1);
		const recorded = readJournal(journals[0]);
		expect(recorded).toHaveLength(2);
		expect(recorded.every((e) => e.ok && e.key.length > 0)).toBe(true);
		expect(recorded.map((e) => e.index)).toEqual([0, 1]);

		expect(
			await waitFor(() => parentContexts.some((c) => c.includes("<task-notification>"))),
			"the parent never received the workflow's completion notification",
		).toBe(true);
		expect(parentContexts.find((c) => c.includes("<task-notification>")) ?? "").toMatch(/e2e-fanout\\" completed — 2\/2 agents/);
		expect(childSystemPrompts).toHaveLength(childPrompts.length);
		expect(childSystemPrompts.every((p) => p.includes("<workflow_child>"))).toBe(true);
		expect(childSystemPrompts[0]).toContain("Your final message IS the return value");
	}, 90_000);

	it("runs a saved workflow by name, with schema and a nested child, end to end", async () => {
		const cwd = workflowProject();
		writeFiles(cwd, {
			".pi/workflows/child.js":
				'export const meta = { name: "child", description: "the nested one" };\n' +
				'const found = await agent("NESTED-TASK-MARKER", { label: "scan", schema: { type: "object", properties: { files: { type: "array", items: { type: "string" } } }, required: ["files"] } });\n' +
				"return found.files.length;",
			".pi/workflows/parent.js":
				'export const meta = { name: "parent", description: "the outer one" };\nconst count = await workflow("child", { depth: 1 });\nreturn "child found " + count;',
		});

		const childPrompts: string[] = [];
		const res = await runOffline(cwd, "run the saved workflow", (ctx) => {
			if (!isParentCtx(ctx)) {
				const seen = asText(ctx);
				childPrompts.push(seen);
				const answered = getCurrentTools(ctx.messages).length > 0 && /Recorded\./.test(seen);
				return answered ? fauxText("done") : fauxToolCall("StructuredOutput", { files: ["a.ts", "b.ts"] }, { id: "so-1" });
			}
			return asText(ctx).includes("Task ID")
				? fauxText("workflow launched")
				: fauxToolCall("SubagentWorkflow", { name: "parent" }, { id: "wf-call-named" });
		});

		expect(asText(res.parentSession as any)).toContain("Task ID");
		expect(
			await waitFor(() => childPrompts.some((p) => p.includes("NESTED-TASK-MARKER"))),
			`child prompts seen: ${childPrompts.length}`,
		).toBe(true);
		await res.manager?.waitForAll();

		const journals = journalsFor(cwd);
		expect(journals).toHaveLength(1);
		const recorded = readJournal(journals[0]);
		expect(recorded).toHaveLength(1);
		expect(recorded[0].index).toBe(0);
		expect(JSON.parse(String(recorded[0].text))).toEqual({ files: ["a.ts", "b.ts"] });
	}, 90_000);

	it("surfaces a script that fails to parse instead of launching it", async () => {
		const childPrompts: string[] = [];
		const res = await runOffline(
			workflowProject(),
			"run the broken workflow",
			(ctx) => {
				if (!isParentCtx(ctx)) {
					childPrompts.push(asText(ctx));
					return fauxText("SUBAGENT-DONE");
				}
				return asText(ctx).includes("PURE LITERAL")
					? fauxText("reported")
					: workflowCall('export const meta = { name: computeName(), description: "x" };\n', "wf-call-2");
			},
			12,
		);

		expect(asText(res.parentSession as any)).toContain("PURE LITERAL");
		expect(childPrompts).toHaveLength(0);
	}, 60_000);
});

const LIVE = false; // Always offline in this vendored suite.
const LIVE_TIMEOUT = 180_000;
const LIVE_VITEST_TIMEOUT = LIVE_TIMEOUT + 60_000;
const LIVE_SETTLE_TIMEOUT = 150_000;

describe.runIf(LIVE)("Workflow end to end (live LLM, opt-in)", () => {
	async function runLive(cwd: string, prompt: string) {
		run = await runPrintMode({ prompt, cwd, timeoutMs: LIVE_TIMEOUT });
		const calls = toolCallsNamed(run.parentSession, "SubagentWorkflow");
		expect(calls.length, "the model never called SubagentWorkflow").toBeGreaterThan(0);
		expect(toolResultsNamed(run.parentSession, "SubagentWorkflow").join("\n")).toContain("Task ID");
		return calls;
	}

	async function waitJournal(cwd: string, pred: (entries: ReturnType<typeof entriesFor>) => boolean) {
		const settled = await waitFor(() => pred(entriesFor(cwd)), LIVE_SETTLE_TIMEOUT);
		const recorded = entriesFor(cwd);
		expect(settled, `journal entries: ${JSON.stringify(recorded)}`).toBe(true);
		return recorded;
	}

	it(
		"a real model runs a saved workflow by name, and its agent reaches a real session",
		async () => {
			const cwd = workflowProject();
			writeFiles(cwd, {
				".pi/workflows/live-smoke.js":
					'export const meta = { name: "live-smoke", description: "one agent, one token", phases: [{ title: "Smoke" }] };\nphase("Smoke");\n' +
					'const answer = await agent("Reply with exactly the token WF_LIVE_OK and nothing else.", { label: "echo" });\nreturn answer;',
			});
			const calls = await runLive(
				cwd,
				'Use the SubagentWorkflow tool to run the saved workflow called "live-smoke". Pass it as the `name` parameter — do not write a script of your own. Then tell me the task id it returned.',
			);
			expect(calls.some((c) => c.name === "live-smoke")).toBe(true);
			const recorded = await waitJournal(cwd, (entries) => entries.some((e) => e.ok));
			expect(recorded.map((e) => e.text ?? "").join("\n")).toMatch(/WF_LIVE_OK/i);
		},
		LIVE_VITEST_TIMEOUT,
	);

	it(
		"a real model dispatches an inline script, and its parallel agents both run",
		async () => {
			const script =
				'export const meta = { name: "live-fanout", description: "two agents", phases: [{ title: "Work" }] };\nphase("Work");\n' +
				'const results = await parallel([\n  () => agent("Reply with exactly the token WF_ONE_OK and nothing else.", { label: "one" }),\n' +
				'  () => agent("Reply with exactly the token WF_TWO_OK and nothing else.", { label: "two" }),\n]);\nreturn results;';
			const cwd = workflowProject();
			const calls = await runLive(
				cwd,
				`Call the SubagentWorkflow tool once, passing EXACTLY the following script as the\n\`script\` parameter. Do not modify it, do not summarize it, and do not use \`name\`.\nThen tell me the task id it returned.\n\n${script}`,
			);
			expect(calls.some((c) => typeof c.script === "string" && String(c.script).includes("live-fanout"))).toBe(true);
			const recorded = await waitJournal(cwd, (entries) => {
				const text = entries.map((e) => e.text ?? "").join("\n");
				return /WF_ONE_OK/i.test(text) && /WF_TWO_OK/i.test(text);
			});
			expect(recorded.every((e) => e.ok)).toBe(true);
		},
		LIVE_VITEST_TIMEOUT,
	);

	it(
		"a schema-bearing agent answers through StructuredOutput against a real provider",
		async () => {
			const script =
				'export const meta = { name: "live-schema", description: "one structured answer" };\n' +
				'const picked = await agent("Pick the fruit named in this sentence: the banana is yellow. Answer through the StructuredOutput tool.", { label: "pick", schema: { type: "object", properties: { fruit: { type: "string" } }, required: ["fruit"] } });\nreturn picked.fruit;';
			const cwd = workflowProject();
			await runLive(
				cwd,
				`Call the SubagentWorkflow tool once, passing EXACTLY the following script as the\n\`script\` parameter. Do not modify it. Then tell me the task id it returned.\n\n${script}`,
			);
			const recorded = await waitJournal(cwd, (entries) => entries.some((e) => e.ok && (e.text ?? "").trim().startsWith("{")));
			const payload = JSON.parse(String(recorded.find((e) => (e.text ?? "").trim().startsWith("{"))?.text)) as { fruit?: unknown };
			expect(typeof payload.fruit).toBe("string");
			expect(String(payload.fruit)).toMatch(/banana/i);
		},
		LIVE_VITEST_TIMEOUT,
	);
});
