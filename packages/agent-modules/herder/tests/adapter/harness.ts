import { writeFileSync } from "node:fs";
import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import { registerHerder } from "../../src/adapter/extension.ts";
import type { HerderRuntime, LaunchOutcome, LaunchProgress, LaunchRequest, RuntimeEnv, RuntimeFactory, StatusReport, StepActivity } from "../../src/adapter/runtime.ts";
import type { Herder, HerderOptions } from "../../src/adapter/session.ts";
import { ACTIVITY_EVENT } from "../../src/config.ts";
import { activeRun, openRun, type RunStore } from "../../src/run/store.ts";
import type { AgentOptions, IntegrateOptions } from "../../src/types.ts";
import type { GitFixture, GitFixtureLifecycle } from "../support/git-fixture.ts";
import { makeGoal } from "../support/helpers.ts";

export const VALID_GOAL = makeGoal();

interface FakeLaunch { launch: number; request: LaunchRequest; stopped?: string; settle(outcome?: Partial<LaunchOutcome>): void }

export class FakeRuntime implements HerderRuntime {
	readonly env: RuntimeEnv;
	readonly calls: Array<[string, ...unknown[]]> = [];
	readonly launches: FakeLaunch[] = [];
	stepActivity: Omit<StepActivity, "state"> | undefined;
	stepGate: Promise<unknown> | undefined;
	launchGate: Promise<unknown> | undefined;
	launchProgress?: LaunchProgress;
	onLaunching?: (progress: LaunchProgress) => void;
	holdOnStop = false;
	readonly signals: AbortSignal[] = [];
	constructor(env: RuntimeEnv) { this.env = env; }

	roles() { return ["worker", "reviewer"]; }
	readOnlyRoles() { return ["reviewer"]; }
	start() { this.calls.push(["start"]); }
	async step(prompt: string, opts: AgentOptions, signal?: AbortSignal) {
		this.calls.push(["step", prompt, opts]);
		if (signal) this.signals.push(signal);
		if (this.stepGate) {
			await Promise.race([this.stepGate, new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }))]);
			this.calls.push(["step settled", signal?.aborted ?? false]);
			if (signal?.aborted) return { status: "stopped" as const, key: "step-0", reused: false };
		}
		if (this.stepActivity) {
			this.env.onActivity({ ...this.stepActivity, state: "running" });
			this.env.onActivity({ ...this.stepActivity, state: "settled" });
		}
		return { status: "ok" as const, key: "step-0", commit: "c".repeat(40), reused: false };
	}
	async integrate(source: string, opts: IntegrateOptions, _signal?: AbortSignal, _report?: StatusReport) {
		this.calls.push(["integrate", source, opts]);
		return { status: "integrated" as const, head: "d".repeat(40), checks: [] };
	}
	async check(request: { checks?: string[]; commit?: string }, _signal?: AbortSignal, _report?: StatusReport) { this.calls.push(["check", request]); return []; }
	async verify(_signal?: AbortSignal, _report?: StatusReport) {
		this.calls.push(["verify"]);
		return { verdict: "met" as const, head: "d".repeat(40), checks: [], criteria: [], gaps: [], verifierRan: false };
	}
	async deliver(request: { mode: string; curate?: boolean }, confirm: (summary: string) => Promise<boolean>) {
		this.calls.push(["deliver", request]);
		const mode = request.mode as "series";
		if (!(await confirm("deliver 1 commit"))) return { status: "cancelled" as const, mode };
		this.env.run.journal.append({ t: "delivery.completed", mode, target: "main", tip: "d".repeat(40), commits: ["d".repeat(40)] });
		return { status: "delivered" as const, mode, target: "main", tip: "d".repeat(40), commits: ["d".repeat(40)] };
	}
	async launch(request: LaunchRequest, progress?: LaunchProgress) {
		this.calls.push(["launch", request]);
		this.launchProgress = progress;
		if (progress) this.onLaunching?.(progress);
		if (this.launchGate) await this.launchGate;
		const { launch } = this.env.run.writeScript(request.source);
		this.env.run.journal.append({ t: "script.launched", launch, scriptSha256: "0".repeat(64), args: request.args ?? null, head: this.env.run.state().integrationHead!, ...(request.resume ? { resumes: request.resume } : {}) });
		let resolve!: (outcome: LaunchOutcome) => void;
		const done = new Promise<LaunchOutcome>((r) => { resolve = r; });
		const entry: FakeLaunch = {
			launch, request,
			settle: (outcome = {}) => {
				const settled = { launch, status: "completed" as const, reused: 0, changed: 0, new: 0, ...outcome };
				this.env.run.journal.append({ t: "script.settled", launch, status: settled.status, reused: settled.reused, changed: settled.changed, new: settled.new });
				resolve(settled);
			},
		};
		this.launches.push(entry);
		return { launch, done, stop: (reason?: string) => { entry.stopped = reason ?? "stopped"; if (!this.holdOnStop) entry.settle({ status: "stopped" }); } };
	}
	async abandon(reason: string) {
		this.calls.push(["abandon", reason]);
		this.env.run.journal.append({ t: "run.finished", status: "abandoned", reason });
	}
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

export interface HarnessOptions {
	cwd: string; sessionId?: string; sessionFile?: string; hasUI?: boolean; options?: Partial<HerderOptions>;
	events?: ReturnType<typeof createEventBus>; context?: Record<string, unknown>;
}

export function harness({ cwd, sessionId = "session-a", sessionFile, hasUI = true, options = {}, events = createEventBus(), context = {} }: HarnessOptions) {
	const handlers = new Map<string, Handler[]>(), commands = new Map<string, any>(), tools = new Map<string, any>();
	const statuses = new Map<string, string>(), sent: any[] = [], notices: Array<{ text: string; level?: string }> = [], snapshots: any[] = [];
	events.on(ACTIVITY_EVENT, (snapshot) => snapshots.push(snapshot));
	const runtimes: FakeRuntime[] = [];
	const createRuntime: RuntimeFactory = (env) => { const rt = new FakeRuntime(env); runtimes.push(rt); return rt; };
	const confirm = vi.fn(async (_title: string, _body: string, _opts?: { signal?: AbortSignal }) => true);
	const ctx = {
		mode: hasUI ? "rpc" : "print", hasUI, cwd,
		ui: {
			notify: vi.fn((text: string, level?: string) => notices.push({ text, level })),
			setStatus: vi.fn((key: string, value?: string) => { if (value) statuses.set(key, value); else statuses.delete(key); }),
			confirm,
		},
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile },
		modelRegistry: {}, model: undefined, ...context,
	} as unknown as ExtensionContext;
	const pi = {
		on: (name: string, handler: Handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		registerCommand: (name: string, command: unknown) => commands.set(name, command),
		appendEntry: vi.fn(),
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool),
		sendMessage: vi.fn((message: unknown) => { sent.push(message); }),
		getThinkingLevel: () => "medium",
		events,
	} as unknown as ExtensionAPI;
	const herder: Herder = registerHerder(pi, { createRuntime, ...options });
	return {
		pi, ctx, herder, commands, tools, handlers, statuses, sent, notices, snapshots, runtimes, confirm, events,
		command: (args: string) => commands.get("herder").handler(args, ctx) as Promise<void>,
		tool: (name: string, params: unknown, signal?: AbortSignal) => tools.get(name).execute("call", params, signal, undefined, ctx),
		shutdown: async () => { for (const handler of handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown" }, ctx); },
		lastNotice: () => notices.at(-1),
		runtime: () => runtimes.at(-1)!,
	};
}

export type AdapterHarness = ReturnType<typeof harness>;

export function openAdapter(fixtures: GitFixtureLifecycle, opts: Partial<HarnessOptions> & { fixture?: GitFixture } = {}): { fixture: GitFixture; h: AdapterHarness } {
	const fixture = opts.fixture ?? fixtures.create();
	const h = harness({ ...opts, cwd: opts.cwd ?? fixture.dir });
	fixtures.cleanup(h.shutdown);
	return { fixture, h };
}

export async function startAndApprove(
	h: AdapterHarness, fixture: GitFixture, opts: { goal?: string; goalText?: string; viaTool?: boolean } = {},
): Promise<{ runId: string; run: RunStore }> {
	const goal = opts.goal ?? "add a greeting to the CLI";
	const runId = opts.viaTool
		? (await h.tool("herder_run", { action: "start", goal })).details.runId as string
		: (await h.command(goal), activeRun(fixture.commonDir)!);
	const run = openRun(fixture.commonDir, runId);
	writeFileSync(run.paths.goal, opts.goalText ?? VALID_GOAL);
	await h.tool("herder_run", { action: "approve_goal" });
	return { runId, run };
}
