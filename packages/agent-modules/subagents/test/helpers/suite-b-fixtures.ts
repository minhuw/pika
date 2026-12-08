import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import type { AgentManager } from "../../src/agent-manager.js";
import type { AgentRecord, ScheduledSubagent } from "../../src/types.js";
import type { WorkflowAgentEntry, WorkflowEntry } from "../../src/workflow/progress.js";
import {
	type RunWorkflowOptions,
	runWorkflow,
	type WorkflowGateResult,
	type WorkflowHost,
	type WorkflowRunResult,
	type WorkflowSpawnRequest,
	type WorkflowSpawnResult,
} from "../../src/workflow/runtime.js";
import { type BootedPi, ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./boot-extension.js";

export { type BootedPi, ctx, flush, type Hermetic, hermeticDir, makePi, textOf };

export const WORKFLOW_HEAD = 'export const meta = { name: "probe", description: "a test workflow" };\n';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

export async function isPending(p: Promise<unknown>, waitMs = 25): Promise<boolean> {
	const sentinel = Symbol("pending");
	const winner = await Promise.race([
		p.then(
			() => "resolved",
			() => "rejected",
		),
		new Promise((r) => setTimeout(() => r(sentinel), waitMs)),
	]);
	return winner === sentinel;
}

export async function waitFor(predicate: () => boolean, timeoutMs = 20_000, stepMs = 25): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

export function createTempDirs(defaultPrefix = "pi-test-") {
	const dirs: string[] = [];
	return {
		dir(prefix = defaultPrefix): string {
			const d = mkdtempSync(join(tmpdir(), prefix));
			dirs.push(d);
			return d;
		},
		track(d: string): string {
			dirs.push(d);
			return d;
		},
		cleanup(): void {
			for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
		},
	};
}

export function writeFiles(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
}

export function writeAgentFile(cwd: string, name: string, content?: string): string {
	const path = join(cwd, ".pi", "agents", `${name}.md`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content ?? `---\ndescription: ${name}\ntools: read\n---\n${name}\n`);
	return path;
}

export function writeAgentFiles(cwd: string, agents: Record<string, string>): void {
	for (const [name, content] of Object.entries(agents)) writeAgentFile(cwd, name, content);
}

export function writeSubagentsSettings(dir: string, settings: unknown, scope: "project" | "global" = "project"): string {
	const path = scope === "project" ? join(dir, ".pi", "subagents.json") : join(dir, "subagents.json");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, typeof settings === "string" ? settings : JSON.stringify(settings));
	return path;
}

export function saveEnv(keys: string[]): () => void {
	const saved = keys.map((k) => [k, process.env[k]] as const);
	return () => {
		for (const [k, v] of saved) {
			if (v == null) delete process.env[k];
			else process.env[k] = v;
		}
	};
}

export function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
	const restore = saveEnv(Object.keys(vars));
	for (const [k, v] of Object.entries(vars)) {
		if (v == null) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		return fn();
	} finally {
		restore();
	}
}

export function clearSubagentGlobals(): void {
	delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
	delete (globalThis as any)[Symbol.for("pi-subagents:host")];
}

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
}

export const execResult = (overrides: Partial<ExecResult> = {}): ExecResult => ({
	stdout: "",
	stderr: "",
	code: 0,
	killed: false,
	...overrides,
});

export function runRealExec(command: string, args: string[], options?: { cwd?: string; timeout?: number }): ExecResult {
	try {
		const stdout = execFileSync(command, args, {
			cwd: options?.cwd,
			encoding: "utf-8",
			stdio: ["pipe", "pipe", "pipe"],
			timeout: options?.timeout,
		});
		return { stdout, stderr: "", code: 0, killed: false };
	} catch (err: any) {
		return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: err.status ?? 1, killed: false };
	}
}

export function makeExecPi(
	custom?: (
		command: string,
		args: string[],
		options?: { cwd?: string; timeout?: number },
	) => ExecResult | undefined | Promise<ExecResult | undefined>,
): ExtensionAPI {
	return {
		exec: vi.fn(async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
			const handled = await custom?.(command, args, options);
			return handled ?? runRealExec(command, args, options);
		}),
	} as unknown as ExtensionAPI;
}

export function gitExec(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
}

export function initGitRepo(opts: { prefix?: string; files?: Record<string, string>; commitMessage?: string } = {}): string {
	const dir = mkdtempSync(join(tmpdir(), opts.prefix ?? "pi-git-test-"));
	gitExec(dir, ["init"]);
	gitExec(dir, ["config", "user.email", "test@test.com"]);
	gitExec(dir, ["config", "user.name", "Test"]);
	const files = opts.files ?? { "README.md": "# Test repo" };
	writeFiles(dir, files);
	gitExec(dir, ["add", "."]);
	gitExec(dir, ["commit", "-m", opts.commitMessage ?? "initial"]);
	return dir;
}

export function dispatchingBus() {
	const handlers = new Map<string, ((data: unknown) => void)[]>();
	return {
		emit: vi.fn((event: string, data: unknown) => {
			for (const h of [...(handlers.get(event) ?? [])]) h(data);
		}),
		on: vi.fn((event: string, handler: (data: unknown) => void) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () =>
				handlers.set(
					event,
					(handlers.get(event) ?? []).filter((h) => h !== handler),
				);
		}),
	};
}

export function makeRpcClient(bus: ReturnType<typeof dispatchingBus>, prefix = "subagents:rpc:") {
	let seq = 0;
	return async (channel: string, payload: Record<string, unknown> = {}): Promise<any> => {
		const requestId = `req-${++seq}`;
		let reply: any;
		bus.on(`${prefix}${channel}:reply:${requestId}`, (r) => {
			reply = r;
		});
		bus.emit(`${prefix}${channel}`, { requestId, ...payload });
		await vi.waitFor(() => expect(reply).toBeDefined());
		return reply;
	};
}

let fakeSessionSeq = 0;
export function fakeSession(overrides: { file?: string; id?: string; [k: string]: any } = {}) {
	const { file, id = `sess-${++fakeSessionSeq}`, ...rest } = overrides;
	return {
		sessionId: id,
		sessionManager: { getSessionFile: () => file },
		steer: vi.fn().mockResolvedValue(undefined),
		dispose: vi.fn(),
		subscribe: vi.fn(() => () => {}),
		messages: [],
		getActiveToolNames: vi.fn(() => []),
		...rest,
	} as any;
}

export function makeAgentRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
	return {
		id: "agent-1",
		type: "worker",
		description: "a child",
		status: "completed",
		result: "the answer",
		toolUses: 0,
		startedAt: 0,
		lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
		compactionCount: 0,
		...overrides,
	} as AgentRecord;
}

export function makeModelRegistry(models: any[], overrides: Record<string, unknown> = {}) {
	return {
		find: vi.fn((provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id)),
		getAvailable: vi.fn(() => models),
		getAll: vi.fn(() => models),
		...overrides,
	} as any;
}

export function makeScheduledJob(overrides: Partial<ScheduledSubagent> = {}): ScheduledSubagent {
	return {
		id: `job-${Math.random().toString(36).slice(2, 10)}`,
		name: "test-job",
		description: "test",
		schedule: "5m",
		scheduleType: "interval",
		intervalMs: 5 * 60_000,
		subagent_type: "worker",
		prompt: "hello",
		enabled: true,
		createdAt: new Date().toISOString(),
		runCount: 0,
		...overrides,
	};
}

export async function bindSessionStart(lifecycle: Map<string, any>, ctxOverrides: Record<string, unknown> = {}) {
	const bindCtx = ctx(ctxOverrides);
	if (!("sessionManager" in ctxOverrides)) bindCtx.sessionManager.getSessionId = vi.fn(() => undefined);
	await lifecycle.get("session_start")?.({}, bindCtx);
	return bindCtx;
}

export interface WorkflowGateCall {
	command: string;
	agentId: string;
	cwd?: string;
}

export interface WorkflowResumeCall {
	agentId: string;
	prompt: string;
}

export interface StubWorkflowHost {
	host: WorkflowHost;
	calls: WorkflowSpawnRequest[];
	gateCalls: WorkflowGateCall[];
	resumeCalls: WorkflowResumeCall[];
	aborted: string[];
}

export type StubWorkflowHostOptions =
	| ((request: WorkflowSpawnRequest) => Promise<WorkflowSpawnResult> | WorkflowSpawnResult)
	| {
			reply?: (request: WorkflowSpawnRequest) => Promise<WorkflowSpawnResult> | WorkflowSpawnResult;
			gate?: (command: string, opts: { agentId: string; cwd?: string }) => Promise<WorkflowGateResult> | WorkflowGateResult;
			resume?: (call: WorkflowResumeCall) => Promise<WorkflowSpawnResult> | WorkflowSpawnResult;
			includeOptional?: boolean;
	  };

export function stubWorkflowHost(options?: StubWorkflowHostOptions): StubWorkflowHost {
	const cfg = typeof options === "function" ? { reply: options } : (options ?? {});
	const calls: WorkflowSpawnRequest[] = [];
	const gateCalls: WorkflowGateCall[] = [];
	const resumeCalls: WorkflowResumeCall[] = [];
	const aborted: string[] = [];
	const host: WorkflowHost = {
		async spawnAgent(request) {
			calls.push(request);
			return cfg.reply ? await cfg.reply(request) : { ok: true, text: `ok:${request.prompt}` };
		},
		abortAgent(agentId) {
			aborted.push(agentId);
		},
	};
	if (cfg.includeOptional || cfg.gate || cfg.resume) {
		host.runGate = async (command, gateOptions) => {
			gateCalls.push({ command, agentId: gateOptions.agentId, cwd: gateOptions.cwd });
			return cfg.gate ? await cfg.gate(command, gateOptions) : { ok: true, output: "" };
		};
		host.resumeAgent = async (agentId, prompt) => {
			resumeCalls.push({ agentId, prompt });
			return cfg.resume ? await cfg.resume({ agentId, prompt }) : { ok: true, text: `resumed:${prompt}` };
		};
	}
	return { host, calls, gateCalls, resumeCalls, aborted };
}

export function runWorkflowBody(body: string, options: Omit<RunWorkflowOptions, "script">): Promise<WorkflowRunResult> {
	return runWorkflow({ script: WORKFLOW_HEAD + body, ...options });
}

export const agentEntries = (progress: readonly WorkflowEntry[]): WorkflowAgentEntry[] =>
	progress.filter((entry): entry is WorkflowAgentEntry => entry.type === "workflow_agent");

export const makeWorkflowRequest = (overrides: Partial<WorkflowSpawnRequest> = {}): WorkflowSpawnRequest => ({
	agentId: "wf-agent-0",
	index: 0,
	prompt: "do the thing",
	label: "step",
	agentType: "worker",
	...overrides,
});

export function stubWorkflowManager(
	settle: (type: string, prompt: string, options: any) => Promise<AgentRecord> | AgentRecord = () => makeAgentRecord(),
) {
	const abort = vi.fn();
	const records = new Map<string, AgentRecord>();
	const resume = vi.fn(async () => makeAgentRecord({ id: "agent-1", result: "resumed" }));
	const spawnAndWait = vi.fn(async (_pi: any, _ctx: any, type: string, prompt: string, options: any, onSpawned?: (id: string) => void) => {
		const settled = await settle(type, prompt, options);
		records.set(settled.id, settled);
		onSpawned?.(settled.id);
		return { id: settled.id, record: settled };
	});
	const getRecord = (id: string) => records.get(id);
	return { manager: { spawnAndWait, abort, resume, getRecord } as unknown as AgentManager, spawnAndWait, abort, resume, records };
}

export function firstUserText(context: { messages: Array<{ role: string; content?: unknown }> }): string {
	const content = context.messages.find((m) => m.role === "user")?.content;
	if (typeof content === "string") return content;
	return ((content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
}

export function toolResultTexts(context: {
	messages: Array<{ role: string; content?: unknown; toolName?: string }>;
}): Array<{ name: string; text: string }> {
	return context.messages
		.filter((m) => m.role === "toolResult")
		.map((m) => ({
			name: m.toolName ?? "",
			text: ((m.content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join(""),
		}));
}

export function findFilesBySuffix(root: string, suffix: string): string[] {
	let entries: string[];
	try {
		entries = readdirSync(root);
	} catch {
		return [];
	}
	return entries.flatMap((e) => {
		const full = join(root, e);
		if (statSync(full).isDirectory()) return findFilesBySuffix(full, suffix);
		return full.endsWith(suffix) ? [full] : [];
	});
}
