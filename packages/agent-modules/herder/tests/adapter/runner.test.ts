import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import { createRuntimeFactory } from "../../src/adapter/runtime.ts";
import { useGitFixtures, useTempDirs } from "../support/git-fixture.ts";
import { builtinRoles, events, makeGoal } from "../support/helpers.ts";
import { openAdapter, startAndApprove } from "./harness.ts";

const GOAL = makeGoal({ title: "Look around", intent: "The project needs a survey.", criteria: ["- AC-1: WHEN the survey is done THE SYSTEM SHALL report it. verify: check:ok"], checks: ["| ok | true | 1m | yes |"] });
const tempDirs = useTempDirs("herder-runner-");
let dir: string, previousAgentDir: string | undefined;
beforeEach(() => { dir = tempDirs(); previousAgentDir = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = join(dir, "agent"); });
const fixtures = useGitFixtures({ afterCleanup: () => { if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir; } });
const emptyRuntime = () => ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const sessionFiles = (sessions: string) => (existsSync(sessions) ? readdirSync(sessions).filter((name) => name.endsWith(".jsonl")) : []);

async function approvedRun(runtime: ModelRuntime, context: Record<string, unknown>, sessionFile?: string, linked = false) {
	const fixture = fixtures.create(), cwd = linked ? join(dir, "feature-checkout") : fixture.dir;
	if (linked) fixture.git("worktree", "add", "-q", "-b", "feature", cwd);
	const { h } = openAdapter(fixtures, {
		fixture, cwd, ...(sessionFile ? { sessionFile } : {}),
		context: { modelRegistry: new ModelRegistry(runtime), ...context }, options: { createRuntime: createRuntimeFactory({ roles: builtinRoles }) },
	});
	const { run } = await startAndApprove(h, fixture, { goal: "look around", goalText: GOAL });
	writeFileSync(run.paths.plan, "- [ ] T1 (AC-1) look around\n");
	return { fixture, h, run };
}

describe("default step runner", () => {
	it.each([
		["the holding session's file as parent", true, false],
		["no parent header when the holding session has no file", false, false],
		["the main checkout's folder as repo when the run starts in a linked worktree", true, true],
	])("persists each step session in the run with its link and %s", async (_name, withFile, linked) => {
		const runtime = await emptyRuntime(), faux = fauxProvider({ api: "herder-faux-api", provider: "herder-faux", models: [{ id: "main", reasoning: true }] });
		runtime.registerNativeProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("looked around")]);
		const parentFile = withFile ? join(dir, "main-session.jsonl") : undefined;
		const { fixture, h, run } = await approvedRun(runtime, { model: faux.getModel("main") }, parentFile, linked);
		const step = await h.tool("herder_step", { prompt: "look around", role: "explorer", task: "T1" });
		const files = sessionFiles(run.paths.sessions);
		expect([step.details.status, h.notices.filter((n) => n.level === "warning"), files.length]).toEqual(["ok", [], 1]);
		const file = join(run.paths.sessions, files[0]!), entries = lines(file), header = entries[0];
		expect(header).toMatchObject({ type: "session" });
		if (parentFile) expect(header.parentSession).toBe(parentFile); else expect(header).not.toHaveProperty("parentSession");
		const link = entries.find((e) => e.type === "custom" && e.customType === "pi-extensions.session-link");
		expect(link.data).toEqual({
			kind: "herder-step", parentSessionId: "session-a", ...(parentFile && { parentSessionFile: parentFile }), agentType: "explorer", description: "T1",
			herder: { runId: run.runId, stepKey: step.details.key, stepId: expect.any(String), task: "T1", role: "explorer", attempt: 1, repo: basename(fixture.dir) },
		});
		expect(events(run, "step.completed")[0]).toMatchObject({ key: step.details.key, sessionId: header.id, sessionFile: file });
	});

	it("journals no session file for a step whose prompt fails before the first message", async () => {
		const { h, run } = await approvedRun(await emptyRuntime(), { model: undefined });
		const step = await h.tool("herder_step", { prompt: "look around", role: "explorer" }), failed = events(run, "step.failed");
		expect([step.details, sessionFiles(run.paths.sessions), failed.length, failed[0]])
			.toMatchObject([{ status: "failed", error: { class: "auth", message: expect.stringContaining("No API key") } }, [], 1, { final: true }]);
		for (const key of ["sessionId", "sessionFile"]) expect(failed[0]).not.toHaveProperty(key);
		expect(run.state().steps.get(step.details.key)).not.toHaveProperty("sessionFile");
	});
});
