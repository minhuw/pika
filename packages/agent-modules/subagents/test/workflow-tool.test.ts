import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../src/agent-manager.js";
import { SUBAGENT_TOOL_NAMES } from "../src/agent-runner.js";
import { NO_FALLBACK, registerAgents, setFallbackSubagent } from "../src/agent-types.js";
import subagentsExtension, { WORKFLOW_ENTRY_TYPE, WORKFLOW_FILE_FLAG } from "../src/index.js";
import { isScopeModelsEnabled, setScopeModelsEnabled } from "../src/model-scope.js";
import type { AgentRecord } from "../src/types.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import { compileJsonSchema } from "../src/workflow/json-schema.js";
import * as workflowTasks from "../src/workflow/task.js";
import {
	createTempDirs,
	ctx,
	execResult,
	flush,
	type Hermetic,
	hermeticDir,
	makeModelRegistry,
	makePi,
	makeAgentRecord as record,
	makeWorkflowRequest as request,
	saveEnv,
	sleep,
	stubWorkflowManager as stubManager,
	textOf,
	writeFiles,
} from "./helpers/suite-b-fixtures.js";

const uiCtx = (dir: string, overrides: Record<string, unknown> = {}) =>
	ctx({
		hasUI: true,
		cwd: dir,
		ui: {
			setStatus: vi.fn(),
			setWidget: vi.fn(),
			notify: vi.fn(),
			addAutocompleteProvider: vi.fn(),
			onTerminalInput: vi.fn(() => vi.fn()),
		},
		...overrides,
	});
const makeHost = (manager: AgentManager, ctxOverrides?: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
	createWorkflowHost({ pi: {} as any, ctx: ctx(ctxOverrides), manager, ...extra });

const inlineScript = 'export const meta = { name: "from-inline", description: "inline source" };\n';
const fileScript = 'export const meta = { name: "from-file", description: "file source" };\n';

describe("createWorkflowHost — spawn mapping", () => {
	beforeEach(() => registerAgents(new Map()));

	it("maps records, options, models, schemas, unknown types, and failure states", async () => {
		const s1 = stubManager(() => record({ result: "the answer", toolUses: 3, lifetimeUsage: { input: 100, output: 20, cacheWrite: 5 } }));
		expect(await makeHost(s1.manager).spawnAgent(request({ label: "review:bugs" }))).toMatchObject({
			ok: true,
			text: "the answer",
			tokens: 125,
			outputTokens: 20,
			toolCalls: 3,
		});
		const [, , type, prompt, opts1] = s1.spawnAndWait.mock.calls[0];
		expect([type, prompt, opts1.description, opts1.workflowId, opts1.thinkingLevel]).toEqual([
			"worker",
			"do the thing",
			"review:bugs",
			undefined,
			undefined,
		]);

		const s2 = stubManager();
		const controller = new AbortController();
		await makeHost(s2.manager, undefined, { signal: controller.signal, rootSessionId: "root-1", workflowId: "wf_run1" }).spawnAgent(
			request({ isolation: "worktree", effort: "high" }),
		);
		expect(s2.spawnAndWait.mock.calls[0][4]).toMatchObject({
			isolation: "worktree",
			signal: controller.signal,
			rootSessionId: "root-1",
			workflowId: "wf_run1",
			thinkingLevel: "high",
		});
		expect(s2.spawnAndWait.mock.calls[0][4].bypassQueue).toBeUndefined();

		const fallback = stubManager();
		expect((await makeHost(fallback.manager).spawnAgent(request({ agentType: "no-such-agent" }))).ok).toBe(true);
		expect(fallback.spawnAndWait.mock.calls[0][2]).toBe("worker");
		setFallbackSubagent(NO_FALLBACK);
		try {
			const strict = stubManager();
			const rejected = await makeHost(strict.manager).spawnAgent(request({ agentType: "no-such-agent" }));
			expect(rejected.ok).toBe(false);
			expect(rejected.error).toMatch(/no-such-agent/);
			expect(strict.spawnAndWait).not.toHaveBeenCalled();
		} finally {
			setFallbackSubagent(undefined);
		}

		registerAgents(new Map([["pinned", { name: "pinned", model: "haiku" } as any]]));
		const haiku = { id: "claude-haiku-4-5", name: "Haiku", provider: "anthropic" };
		const sModel = stubManager();
		await makeHost(sModel.manager, { modelRegistry: { find: vi.fn(() => haiku), getAvailable: vi.fn(() => [haiku]) } }).spawnAgent(
			request({ agentType: "pinned" }),
		);
		expect(sModel.spawnAndWait.mock.calls[0][4].model).toBe(haiku);

		const parentModel = { provider: "parent", id: "custom", cost: { input: 7 } };
		const sParent = stubManager();
		expect((await makeHost(sParent.manager, { model: parentModel }).spawnAgent(request())).ok).toBe(true);
		expect(sParent.spawnAndWait.mock.calls[0][4].model).toBe(parentModel);

		const compiled = compileJsonSchema({ type: "object", properties: { a: { type: "string" } } });
		if (!compiled.ok) throw new Error(compiled.message);
		const sSchema = stubManager(() => record({ result: "here you go", structuredJson: '{"a":"x"}' }));
		expect(await makeHost(sSchema.manager).spawnAgent(request({ schema: compiled.compiled }))).toMatchObject({
			ok: true,
			text: '{"a":"x"}',
		});
		expect(sSchema.spawnAndWait.mock.calls[0][4].structuredOutput).toBe(compiled.compiled);

		const sProse = stubManager(() => record({ result: "here you go" }));
		expect(await makeHost(sProse.manager).spawnAgent(request())).toMatchObject({ ok: true, text: "here you go" });
		expect(sProse.spawnAndWait.mock.calls[0][4].structuredOutput).toBeUndefined();

		const sThrow = stubManager(() => {
			throw new Error('Cannot run with isolation: "worktree" — not a git repo');
		});
		const rThrow = await makeHost(sThrow.manager).spawnAgent(request({ isolation: "worktree" }));
		expect(rThrow.ok).toBe(false);
		expect(rThrow.error).toMatch(/isolation: "worktree"/);

		const failed = await makeHost(stubManager(() => record({ status: "error", error: "boom" })).manager).spawnAgent(request());
		expect(failed).toMatchObject({ ok: false, error: "boom" });
		expect(failed.skipped).toBeUndefined();
		expect(await makeHost(stubManager(() => record({ status: "stopped" })).manager).spawnAgent(request())).toMatchObject({
			ok: false,
			skipped: true,
		});
	});

	it.each(["not-a-model", "anthropic/very-expensive", undefined, null])("rejects raw model %s before host side effects", async (model) => {
		const stub = stubManager();
		const context = ctx();
		const res = await createWorkflowHost({ pi: {} as any, ctx: context, manager: stub.manager }).spawnAgent(request({ model } as any));
		expect(res.ok).toBe(false);
		expect(res.error).toMatch(/Model overrides are unavailable/);
		expect(stub.spawnAndWait).not.toHaveBeenCalled();
		expect(stub.resume).not.toHaveBeenCalled();
		expect(context.modelRegistry.find).not.toHaveBeenCalled();
	});
});

describe("createWorkflowHost — scopeModels, worktree cwd, abort/resume/gate & live counters", () => {
	const ALLOWED = { id: "allowed-model", name: "Allowed", provider: "anthropic" };
	const BLOCKED = { id: "blocked-model", name: "Blocked", provider: "anthropic" };
	const modelRegistry = makeModelRegistry([ALLOWED, BLOCKED]);
	const tmp = createTempDirs("wf-tool-");
	let projectDir: string;
	let restoreEnv: () => void;
	let prevEnabled: boolean;
	let notify: ReturnType<typeof vi.fn>;

	const scopedCtx = (overrides: Record<string, unknown> = {}) =>
		ctx({
			cwd: projectDir,
			modelRegistry,
			ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify, addAutocompleteProvider: vi.fn() },
			...overrides,
		});

	beforeEach(() => {
		projectDir = tmp.dir("wf-scope-project-");
		const agentDir = tmp.dir("wf-scope-global-");
		restoreEnv = saveEnv(["PI_CODING_AGENT_DIR"]);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		prevEnabled = isScopeModelsEnabled();
		writeFiles(projectDir, { ".pi/settings.json": JSON.stringify({ enabledModels: ["anthropic/allowed-model"] }) });
		notify = vi.fn();
		registerAgents(
			new Map([
				[
					"pinned",
					{
						name: "pinned",
						displayName: "Pinned",
						description: "pinned",
						extensions: false,
						skills: false,
						model: "anthropic/blocked-model",
						systemPrompt: "pinned",
						promptMode: "replace",
					} as any,
				],
			]),
		);
	});

	afterEach(() => {
		setScopeModelsEnabled(prevEnabled);
		restoreEnv();
		tmp.cleanup();
		registerAgents(new Map());
	});

	it("enforces scopeModels policy across script overrides, pinned agents, inherited models, and toggle-off", async () => {
		setScopeModelsEnabled(true);
		const sRef = stubManager();
		const hRef = createWorkflowHost({ pi: {} as any, ctx: scopedCtx(), manager: sRef.manager });
		for (const model of ["anthropic/blocked-model", "anthropic/allowed-model"]) {
			const res = await hRef.spawnAgent(request({ model }));
			expect(res.ok).toBe(false);
			expect(res.error).toMatch(/Model overrides are unavailable/);
		}
		expect(sRef.spawnAndWait).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();

		const sPin = stubManager();
		const hPin = createWorkflowHost({ pi: {} as any, ctx: scopedCtx(), manager: sPin.manager });
		for (let i = 0; i < 3; i++) expect((await hPin.spawnAgent(request({ agentId: `wf-agent-${i}`, agentType: "pinned" }))).ok).toBe(true);
		expect(sPin.spawnAndWait).toHaveBeenCalledTimes(3);
		expect(sPin.spawnAndWait.mock.calls[0][4].model).toBe(BLOCKED);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("out-of-scope model"), "warning");

		notify.mockClear();
		const sInh = stubManager();
		expect(
			(await createWorkflowHost({ pi: {} as any, ctx: scopedCtx({ model: BLOCKED }), manager: sInh.manager }).spawnAgent(request())).ok,
		).toBe(true);
		expect(sInh.spawnAndWait.mock.calls[0][4].model).toBe(BLOCKED);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("anthropic/blocked-model"), "warning");

		notify.mockClear();
		setScopeModelsEnabled(false);
		const sOff = stubManager();
		const hOff = createWorkflowHost({ pi: {} as any, ctx: scopedCtx(), manager: sOff.manager });
		const named = await hOff.spawnAgent(request({ model: "anthropic/blocked-model" }));
		expect(named.ok).toBe(false);
		expect(named.error).toMatch(/Model overrides are unavailable/);
		expect((await hOff.spawnAgent(request({ agentId: "wf-agent-1", agentType: "pinned" }))).ok).toBe(true);
		expect(sOff.spawnAndWait).toHaveBeenCalledTimes(1);
		expect(sOff.spawnAndWait.mock.calls[0][4].model).toBe(BLOCKED);
		expect(notify).not.toHaveBeenCalled();
	});

	it("propagates existing worktree cwd and omits removed or absent worktree cwd", async () => {
		const wt = tmp.dir("wf-worktree-");
		expect(
			(
				await makeHost(stubManager(() => record({ worktree: { path: wt, branch: "b", baseSha: "sha", workPath: wt } })).manager).spawnAgent(
					request({ isolation: "worktree" }),
				)
			).cwd,
		).toBe(wt);

		const gone = join(wt, "already-removed");
		expect(existsSync(gone)).toBe(false);
		expect(
			(
				await makeHost(
					stubManager(() => record({ worktree: { path: gone, branch: "b", baseSha: "sha", workPath: gone } })).manager,
				).spawnAgent(request({ isolation: "worktree" }))
			).cwd,
		).toBeUndefined();
		expect((await makeHost(stubManager().manager).spawnAgent(request())).cwd).toBeUndefined();
	});

	it("handles abort, resume, pre-cleanup gate hook, gate execution, and live counters (#298)", async () => {
		const stub = stubManager(() => record({ id: "manager-id-7" }));
		const host = makeHost(stub.manager);
		host.abortAgent("wf-agent-0");
		expect(stub.abort).not.toHaveBeenCalled();
		expect((await host.resumeAgent?.("wf-agent-9", "continue"))?.ok).toBe(false);
		expect(stub.resume).not.toHaveBeenCalled();

		await host.spawnAgent(request({ agentId: "wf-agent-3", isolation: "worktree" }));
		expect(stub.spawnAndWait.mock.calls[0][4].onBeforeWorktreeCleanup).toBeUndefined();
		host.abortAgent("wf-agent-3");
		expect(stub.abort).toHaveBeenCalledWith("manager-id-7");
		expect(await host.resumeAgent?.("wf-agent-3", "and now this")).toMatchObject({ ok: true, text: "resumed" });
		expect(stub.resume).toHaveBeenCalledWith("manager-id-7", "and now this", undefined, {
			onToolActivity: expect.any(Function),
			onAssistantUsage: expect.any(Function),
		});

		await host.spawnAgent(request({ isolation: "worktree", gate: "npm test" }));
		expect(stub.spawnAndWait.mock.calls[1][4].onBeforeWorktreeCleanup).toBeInstanceOf(Function);

		const exec1 = vi.fn(async (_c: string, _a?: string[], _o?: Record<string, unknown>) => execResult({ stdout: "3 passing" }));
		const hGate = createWorkflowHost({ pi: { exec: exec1 } as any, ctx: ctx({ cwd: "/session" }), manager: stubManager().manager });
		expect(await hGate.runGate?.("npm test", { agentId: "wf-agent-0", cwd: "/worktree" })).toEqual({ ok: true, output: "3 passing" });
		expect(exec1.mock.calls[0][2]).toMatchObject({ cwd: "/worktree" });
		await hGate.runGate?.("npm test", { agentId: "wf-agent-0" });
		expect(exec1.mock.calls[1][2]).toMatchObject({ cwd: "/session" });

		const failGate = await createWorkflowHost({
			pi: { exec: vi.fn(async () => execResult({ code: 1, stderr: "1 failing" })) } as any,
			ctx: ctx(),
			manager: stubManager().manager,
		}).runGate?.("npm test", { agentId: "wf-agent-0" });
		expect(failGate).toEqual({ ok: false, output: "1 failing" });

		const killedGate = await createWorkflowHost({
			pi: { exec: vi.fn(async () => execResult({ killed: true, code: 0 })) } as any,
			ctx: ctx(),
			manager: stubManager().manager,
		}).runGate?.("sleep 999", { agentId: "wf-agent-0" });
		expect(killedGate?.ok).toBe(false);
		expect(killedGate?.output).toMatch(/timed out/);

		const liveManager = (during: (child: AgentRecord, opts: any) => void) => {
			const child = record({ id: "child-1" });
			return {
				spawnAndWait: vi.fn(async (_pi: any, _c: any, _t: string, _p: string, opts: any, onSpawned?: (id: string) => void) => {
					onSpawned?.(child.id);
					during(child, opts);
					return { id: child.id, record: child };
				}),
				resume: vi.fn(async (_id: string, _p: string, _s: unknown, opts: any) => {
					during(child, opts);
					return child;
				}),
				getRecord: (id: string) => (id === child.id ? child : undefined),
				abort: vi.fn(),
			} as unknown as AgentManager;
		};

		const s1: unknown[] = [];
		const r1 = await makeHost(
			liveManager((child, opts) => {
				opts.onToolActivity({ type: "start", toolName: "read" });
				child.toolUses = 1;
				opts.onToolActivity({ type: "end", toolName: "read" });
				child.lifetimeUsage = { input: 100, output: 20, cacheWrite: 0 };
				opts.onAssistantUsage({ input: 100, output: 20, cacheWrite: 0 });
			}),
		).spawnAgent(request({ onProgress: (info) => s1.push(info) }));
		expect(s1).toEqual([
			{ tokens: 0, outputTokens: 0, toolCalls: 0 },
			{ tokens: 0, outputTokens: 0, toolCalls: 1 },
			{ tokens: 120, outputTokens: 20, toolCalls: 1 },
		]);
		expect(r1).toMatchObject({ tokens: 120, outputTokens: 20, toolCalls: 1 });

		const s2: unknown[] = [];
		let resuming = false;
		const h2 = makeHost(
			liveManager((child, opts) => {
				if (!resuming) {
					child.toolUses = 4;
					child.lifetimeUsage = { input: 400, output: 40, cacheWrite: 0 };
					return;
				}
				child.toolUses = 5;
				child.lifetimeUsage = { input: 430, output: 45, cacheWrite: 0 };
				opts.onAssistantUsage({ input: 30, output: 5, cacheWrite: 0 });
			}),
		);
		await h2.spawnAgent(request({ agentId: "wf-agent-0" }));
		resuming = true;
		expect(await h2.resumeAgent?.("wf-agent-0", "more", undefined, (info) => s2.push(info))).toMatchObject({
			tokens: 35,
			outputTokens: 5,
			toolCalls: 1,
		});
		expect(s2).toEqual([{ tokens: 35, outputTokens: 5, toolCalls: 1 }]);
	});
});

describe("SubagentWorkflow tool, CLI flag, switch & collisions", () => {
	let hermetic: Hermetic;

	afterEach(async () => {
		await flush();
		hermetic?.restore();
		vi.restoreAllMocks();
	});

	const boot = (
		settings: Record<string, unknown> = { fleetView: true, schedulingEnabled: false, workflowsEnabled: true },
		flags: Record<string, string | boolean> = {},
	) => {
		hermetic?.restore();
		hermetic = hermeticDir({ settings });
		const booted = makePi(flags);
		subagentsExtension(booted.pi);
		return booted;
	};
	const execTool = (booted: ReturnType<typeof makePi>, params: Record<string, unknown>, id = "tc-1") =>
		booted.tools.get("SubagentWorkflow").execute(id, params, undefined, undefined, ctx({ cwd: hermetic.dir }));
	const startedTaskId = (result: unknown) => /Task ID: (\S+)/.exec(textOf(result))![1];
	const warnings = (context: any): string[] =>
		context.ui.notify.mock.calls.filter((c: any[]) => c[1] === "warning").map((c: any[]) => String(c[0]));
	const foreign = (name: string, source = "other-ext") => ({
		name,
		description: "some other extension's workflow tool",
		sourceInfo: { source, path: `/x/${source}.ts` },
	});

	it("excludes SubagentWorkflow from subagents and resolves script/scriptPath/name/global/shadow", async () => {
		expect(Object.values(SUBAGENT_TOOL_NAMES)).toContain("SubagentWorkflow");
		expect(SUBAGENT_TOOL_NAMES.WORKFLOW).toBe("SubagentWorkflow");

		const booted = boot();
		const inlineText = textOf(await execTool(booted, { script: inlineScript }));
		expect(inlineText).toMatch(/Workflow "from-inline" started/);
		const scriptLine = inlineText.split("\n").find((l: string) => l.startsWith("Script: "));
		expect(scriptLine && existsSync(scriptLine.slice("Script: ".length))).toBe(true);

		writeFiles(hermetic.dir, { "wf.js": fileScript, "flows/wf.js": fileScript, ".pi/workflows/nightly.js": fileScript });
		const absText = textOf(await execTool(booted, { script: inlineScript, scriptPath: join(hermetic.dir, "wf.js") }, "tc-2"));
		expect(absText).toMatch(/Workflow "from-file" started/);
		expect(absText).not.toMatch(/from-inline/);
		expect(textOf(await execTool(booted, { scriptPath: join("flows", "wf.js") }, "tc-3"))).toMatch(/Workflow "from-file" started/);

		const namedText = textOf(await execTool(booted, { name: "nightly" }, "tc-n1"));
		expect(namedText).toMatch(/Workflow "from-file" started/);
		expect(namedText).toContain(join(".pi", "workflows", "nightly.js"));
		expect(textOf(await execTool(booted, { script: inlineScript, name: "nightly" }, "tc-n2"))).toMatch(/Workflow "from-inline" started/);
		expect(
			textOf(await execTool(booted, { script: inlineScript, title: "Nightly Audit", description: "does the thing" }, "tc-n5")),
		).toMatch(/Workflow "from-inline" started/);

		const globalDir = join(process.env.PI_CODING_AGENT_DIR!, "workflows");
		mkdirSync(globalDir, { recursive: true });
		writeFileSync(join(globalDir, "shared.js"), fileScript);
		expect(textOf(await execTool(booted, { name: "shared" }, "tc-n6"))).toMatch(/Workflow "from-file" started/);

		writeFiles(hermetic.dir, { ".pi/workflows/shared.js": inlineScript });
		expect(textOf(await execTool(booted, { name: "shared" }, "tc-n7"))).toMatch(/Workflow "from-inline" started/);

		writeFiles(hermetic.dir, { ".pi/workflows/shared.js": "// not a workflow\n" });
		const badShadow = textOf(await execTool(booted, { name: "shared" }, "tc-s3"));
		expect(badShadow).toMatch(/is not a workflow script/);
		expect(badShadow).not.toMatch(/started/);
	});

	it.each([
		["missing scriptPath", (d: string) => ({ script: inlineScript, scriptPath: join(d, "nope.js") }), [/Could not read workflow script/]],
		["none given", () => ({}), [/Provide `script`.*`scriptPath`.*or `name`/s]],
		["unknown name lists valid only", () => ({ name: "nightlyy" }), [/No saved workflow named "nightlyy"/, /Available: nightly\./]],
		["non-workflow file refused", () => ({ name: "utils" }), [/is not a workflow script/, /Nothing was run/]],
		["path traversal refused", () => ({ name: "../escaped" }), [/is not a usable workflow name/]],
		[
			"unknown resumeFromRunId",
			() => ({ script: inlineScript, resumeFromRunId: "wf_deadbeef1234" }),
			[/No workflow run "wf_deadbeef1234" in this session/],
		],
		["missing meta block", () => ({ script: "const x = 1;\n" }), [/must begin with .export const meta/]],
	])("rejects invalid invocation: %s", async (name, paramsFn, matches) => {
		const booted = boot();
		writeFiles(hermetic.dir, {
			".pi/workflows/nightly.js": fileScript,
			".pi/workflows/utils.js": "module.exports = { helper: 1 };\n",
			"escaped.js": fileScript,
		});
		const text = textOf(await execTool(booted, paramsFn(hermetic.dir)));
		for (const m of matches) expect(text).toMatch(m);
		expect(text).not.toMatch(/started/);
		if (name === "unknown name lists valid only") expect(text).not.toMatch(/utils/);
	});

	it("handles resumeFromRunId states, background notifications, errors, and session_shutdown kill", async () => {
		const booted = boot();
		const awaitNotification = async (taskId: string) => {
			await vi.waitFor(
				() => expect(booted.pi.sendMessage.mock.calls.some((c: any[]) => String(c[0]?.content).includes(taskId))).toBe(true),
				{
					timeout: 10_000,
				},
			);
			return booted.pi.sendMessage.mock.calls.find((c: any[]) => String(c[0]?.content).includes(taskId))!;
		};

		const started = await execTool(booted, { script: inlineScript }, "tc-r0");
		const runId = (started.details as { taskId: string }).taskId;
		expect(textOf(await execTool(booted, { script: inlineScript, resumeFromRunId: runId }, "tc-r1"))).toMatch(/is still running/);

		let resumed: any;
		for (let i = 0; i < 100; i++) {
			await flush();
			resumed = await execTool(booted, { script: inlineScript, resumeFromRunId: runId }, `tc-r2-${i}`);
			if (!/is still running/.test(textOf(resumed))) break;
			await sleep(20);
		}
		expect(textOf(resumed)).toMatch(new RegExp(`Nothing to replay from ${runId}`));
		expect(textOf(resumed)).toMatch(/started in the background/);

		const okSent = await awaitNotification(
			startedTaskId(await execTool(booted, { script: `${inlineScript}log("scanned 3 files");\nreturn "done here";\n` }, "tc-run")),
		);
		expect(okSent[0].customType).toBe("subagent-notification");
		expect(okSent[1]).toMatchObject({ deliverAs: "steer", triggerTurn: true });
		expect(String(okSent[0].content)).toContain("<result>done here</result>");

		const throwSent = await awaitNotification(
			startedTaskId(await execTool(booted, { script: `${inlineScript}throw new Error("script blew up");\n` }, "tc-throw")),
		);
		expect(String(throwSent[0].content)).toContain("<status>Error:");
		expect(throwSent[0].details).toMatchObject({ status: "error" });
		expect(String(throwSent[0].details.resultPreview)).toContain("script blew up");

		const badSent = await awaitNotification(
			startedTaskId(await execTool(booted, { script: `${inlineScript}const x = "\u0007";\n` }, "tc-bad")),
		);
		expect(String(badSent[0].content)).toContain("control characters");
		expect(badSent[0].details).toMatchObject({ status: "error" });

		const complete = vi.spyOn(workflowTasks, "completeWorkflowTask");
		const hangId = startedTaskId(await execTool(booted, { script: `${inlineScript}await new Promise(() => {});\n` }, "tc-shutdown"));
		await booted.lifecycle.get("session_shutdown")?.({}, ctx({ cwd: hermetic.dir }));
		await vi.waitFor(() =>
			expect(complete).toHaveBeenCalledWith(
				expect.objectContaining({ id: hangId, status: "killed" }),
				expect.objectContaining({ status: "killed" }),
			),
		);
		expect(booted.pi.sendMessage.mock.calls.some((c: any[]) => String(c[0]?.content).includes(hangId))).toBe(false);
	});

	it("handles --subagents-workflow-file flag lifecycle, errors, and nextTurn output", async () => {
		const bAct = boot(undefined, { [WORKFLOW_FILE_FLAG]: "ignored-at-activation.js" });
		expect(bAct.registeredFlags.get(WORKFLOW_FILE_FLAG)).toMatchObject({ type: "string" });
		expect(bAct.pi.getFlag).not.toHaveBeenCalled();

		for (const [flags, expectMatch] of [
			[{ [WORKFLOW_FILE_FLAG]: true }, new RegExp(`--${WORKFLOW_FILE_FLAG}=<path>`)],
			[{}, null],
			[{ [WORKFLOW_FILE_FLAG]: "absent.js" }, /Could not read/],
		] as const) {
			const b = boot(undefined, flags as Record<string, string | boolean>);
			const c = uiCtx(hermetic.dir);
			await b.lifecycle.get("session_start")?.({}, c);
			await flush();
			if (expectMatch) expect(c.ui.notify.mock.calls.some((call: any[]) => expectMatch.test(String(call[0])))).toBe(true);
			else expect(c.ui.notify).not.toHaveBeenCalled();
			expect(b.pi.appendEntry).not.toHaveBeenCalledWith(WORKFLOW_ENTRY_TYPE, expect.anything());
		}

		const bRun = boot(undefined, { [WORKFLOW_FILE_FLAG]: "flow.js" });
		writeFileSync(join(hermetic.dir, "flow.js"), `${fileScript}log("scanned");\nreturn "all clear";\n`);
		await bRun.lifecycle.get("session_start")?.({}, uiCtx(hermetic.dir));
		expect(bRun.pi.getFlag).toHaveBeenCalledWith(WORKFLOW_FILE_FLAG);
		await vi.waitFor(() => expect(bRun.pi.appendEntry).toHaveBeenCalledWith(WORKFLOW_ENTRY_TYPE, expect.anything()), { timeout: 10_000 });
		const [, data] = bRun.pi.appendEntry.mock.calls.find((c: any[]) => c[0] === WORKFLOW_ENTRY_TYPE)!;
		expect(data).toMatchObject({ name: "from-file", status: "completed" });
		expect(data.progress).toContainEqual({ type: "workflow_log", message: "scanned" });
		const sent = bRun.pi.sendMessage.mock.calls.find((c: any[]) => c[0]?.customType === "workflow-result");
		expect(sent?.[1]).toMatchObject({ deliverAs: "nextTurn" });
		expect(String(sent?.[0].content)).toContain("<result>all clear</result>");
	});

	it("governs workflowsEnabled switch, collisions, and settings persistence", async () => {
		const def = boot({});
		expect([
			def.tools.has("SubagentWorkflow"),
			def.tools.has("Agent"),
			def.tools.has("get_subagent_result"),
			def.tools.has("steer_subagent"),
		]).toEqual([false, true, true, true]);
		expect(boot({ workflowsEnabled: false }).tools.has("SubagentWorkflow")).toBe(false);
		const on = boot({ workflowsEnabled: true });
		expect(on.tools.has("SubagentWorkflow")).toBe(true);
		expect(
			(on.tools.get("SubagentWorkflow").promptGuidelines as string[]).filter((g) => /\bAgent\b|handful|number of agents/i.test(g)),
		).toEqual([]);

		for (const settings of [{}, { workflowsEnabled: false }]) {
			const b = boot(settings);
			const path = join(hermetic.dir, "flow.js");
			writeFileSync(path, fileScript);
			b.pi.getFlag.mockReturnValue(path);
			const c = uiCtx(hermetic.dir);
			await b.lifecycle.get("session_start")?.({}, c);
			expect(c.ui.notify.mock.calls.some((call: any[]) => /workflows are off/i.test(String(call[0])))).toBe(true);
			expect(b.pi.appendEntry).not.toHaveBeenCalledWith(WORKFLOW_ENTRY_TYPE, expect.anything());
		}

		const startWith = async (settings: Record<string, unknown>, tools: unknown[] | (() => never)) => {
			const b = boot(settings);
			if (typeof tools === "function") b.pi.getAllTools.mockImplementation(tools);
			else b.pi.getAllTools.mockReturnValue(tools);
			const c = uiCtx(hermetic.dir);
			await b.lifecycle.get("session_start")?.({}, c);
			return { b, c };
		};

		const col = await startWith({ workflowsEnabled: true }, [foreign("SubagentWorkflow")]);
		expect(warnings(col.c).some((m) => /already registers a "SubagentWorkflow" tool/.test(m))).toBe(true);
		expect(warnings(col.c).some((m) => /other-ext/.test(m))).toBe(true);

		const ownBoot = boot({ workflowsEnabled: true });
		ownBoot.pi.getAllTools.mockReturnValue([
			{ name: "SubagentWorkflow", description: ownBoot.tools.get("SubagentWorkflow").description, sourceInfo: { source: "pi-subagents" } },
		]);
		const ownCtx = uiCtx(hermetic.dir);
		await ownBoot.lifecycle.get("session_start")?.({}, ownCtx);
		expect(warnings(ownCtx).filter((m) => /SubagentWorkflow/.test(m))).toEqual([]);

		expect(
			warnings((await startWith({ workflowsEnabled: false }, [foreign("SubagentWorkflow")])).c).filter((m) => /SubagentWorkflow/.test(m)),
		).toEqual([]);
		expect(
			warnings(
				(
					await startWith({ workflowsEnabled: true }, () => {
						throw new Error("Extension runtime not initialized.");
					})
				).c,
			),
		).toEqual([]);

		for (const name of ["Workflow", "workflow", "SubagentWorkflow"]) {
			const { b, c } = await startWith({}, [foreign(name)]);
			expect(b.tools.has("SubagentWorkflow")).toBe(false);
			expect(b.pi.setActiveTools).not.toHaveBeenCalled();
			expect(b.pi.getActiveTools()).toContain("Agent");
			expect(warnings(c)).toEqual([]);
		}

		for (const foreignList of [
			[foreign("Workflow")],
			[foreign("list_workflows"), foreign("github_workflow_run"), foreign("WorkflowTemplate")],
		]) {
			const { b, c } = await startWith({ workflowsEnabled: true }, foreignList);
			expect(b.pi.setActiveTools).not.toHaveBeenCalled();
			expect(b.pi.getActiveTools()).toContain("SubagentWorkflow");
			expect(warnings(c)).toEqual([]);
		}

		const saveUnrelated = async (b: ReturnType<typeof boot>) => {
			initTheme(undefined, false);
			let taken = false;
			await b.commands.get("agents").handler(
				"",
				ctx({
					cwd: hermetic.dir,
					ui: {
						notify: vi.fn(),
						select: vi.fn(async (title: string, options: string[]) =>
							title === "Agents" && !taken ? ((taken = true), options.find((o) => o === "Settings")) : undefined,
						),
						custom: vi.fn(async (factory: any) => {
							const built = factory(
								{ requestRender: () => {} },
								{ fg: (_c: string, text: string) => text },
								{ matches: (data: string, id: string) => id === "tui.select.down" && data === "\x1b[B", getKeys: () => [] },
								() => {},
							);
							built.handleInput("\x1b[B");
							built.handleInput(" ");
						}),
						input: vi.fn(async () => undefined),
					},
				}),
			);
			return JSON.parse(readFileSync(join(hermetic.dir, ".pi", "subagents.json"), "utf-8"));
		};

		const { b: bDef } = await startWith({}, [foreign("Workflow")]);
		expect(await saveUnrelated(bDef)).not.toHaveProperty("workflowsEnabled");
		expect((await saveUnrelated(boot({ workflowsEnabled: false }))).workflowsEnabled).toBe(false);
	});
});
