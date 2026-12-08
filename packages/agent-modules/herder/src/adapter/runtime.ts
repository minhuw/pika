import { loadRoles } from "../agents/roles.ts";
import { parseGoal } from "../artifacts/goal.ts";
import { runChecksInWorktree } from "../checks/runner.ts";
import { LIMITS } from "../config.ts";
import { cleanupRun, deliver, type DeliveryOutcome, type DeliveryRequest } from "../deliver/deliver.ts";
import { createIntegrator } from "../integrate/integrate.ts";
import { baseRef, integrationRef } from "../run/paths.ts";
import type { RunStore } from "../run/store.ts";
import { createStepExecutor, type StepActivity, type StepDeps } from "../steps/executor.ts";
import { launchScript, type LaunchHandle, type LaunchOutcome, type LaunchRequest } from "../steps/launch.ts";
import type { AgentOptions, AgentRunner, CheckResult, Faults, IntegrateOptions, IntegrateResult, Limits, RoleDefinition, StepResult, Vcs } from "../types.ts";
import { cleanupWarning, combineSignals, readTextOrEmpty, requireIntegrationHead, resolveCheckSpecs } from "../utils.ts";
import { verifyRun, type VerifyOutcome } from "../verify/verify.ts";
import { planTasks } from "./status.ts";

export type { DeliveryOutcome, DeliveryRequest, LaunchHandle, LaunchOutcome, LaunchRequest, StepActivity, VerifyOutcome };

export interface RuntimeEnv {
	cwd: string; sessionId: string; vcs: Vcs; run: RunStore; runner: () => AgentRunner;
	signal: AbortSignal; onActivity: (activity: StepActivity) => void; onProgress: () => void;
}
export interface CheckRequest { checks?: string[]; commit?: string }
export type StatusReport = (text: string) => void;
export interface LiveOperation { update: StatusReport; end: () => void }
export interface LaunchProgress {
	phase: (title: string) => void; log: (message: string) => void; activity: (activity: StepActivity) => void;
	integrate: (task?: string) => LiveOperation;
}
export interface HerderRuntime {
	roles(): string[];
	readOnlyRoles(): string[];
	start(): void;
	step(prompt: string, opts: AgentOptions, signal?: AbortSignal): Promise<StepResult>;
	integrate(source: string, opts: IntegrateOptions, signal?: AbortSignal, report?: StatusReport): Promise<IntegrateResult>;
	check(request: CheckRequest, signal?: AbortSignal, report?: StatusReport): Promise<CheckResult[]>;
	verify(signal?: AbortSignal, report?: StatusReport): Promise<VerifyOutcome>;
	deliver(request: DeliveryRequest, confirm: (summary: string) => Promise<boolean>, signal?: AbortSignal, report?: StatusReport): Promise<DeliveryOutcome>;
	launch(request: LaunchRequest, progress?: LaunchProgress): LaunchHandle | Promise<LaunchHandle>;
	abandon(reason: string): string | void | Promise<string | void>;
}
export type RuntimeFactory = (env: RuntimeEnv) => HerderRuntime;
export interface RuntimeOptions { roles?: () => ReadonlyMap<string, RoleDefinition>; limits?: Limits; faults?: Faults; sleep?: StepDeps["sleep"] }

export const CHECK_SLOT = "check";
const activeCheckSlots = new Set<string>();
const integrateCheckLabel = (task: string | undefined, id: string) => `${task ? `${task} ` : ""}integrating · check ${id}`;

export function createRuntimeFactory(options: RuntimeOptions = {}): RuntimeFactory {
	return (env) => {
		const { run, vcs } = env, { runId } = run;
		const roles = () => options.roles?.() ?? loadRoles();
		const goal = () => {
			const state = run.state();
			if (!state.goal) throw new Error(`The goal of Herder run ${runId} is not approved yet.`);
			let parsed: ReturnType<typeof parseGoal> | undefined;
			try { parsed = parseGoal(readTextOrEmpty(run.paths.goal)); } catch {}
			return { checks: state.goal.checks, title: parsed?.title ?? state.title ?? "", maxAgents: Math.min(LIMITS.agentsPerRun, parsed?.budget.maxAgents ?? Infinity) };
		};
		const progress = () => { try { run.renderProgress(planTasks(run)); } catch {} env.onProgress(); };
		const combine = (signal?: AbortSignal) => combineSignals(env.signal, signal);
		const stepDeps = (signal: AbortSignal): StepDeps => {
			const { checks, maxAgents } = goal();
			return { runId, store: run, vcs, runner: env.runner(), roles: roles(), checks, maxAgents, signal, limits: options.limits, faults: options.faults, sleep: options.sleep, onProgress: progress, onActivity: env.onActivity };
		};
		const integrator = (signal: AbortSignal) => createIntegrator({ runId, store: run, vcs, checks: goal().checks, faults: options.faults, signal, onProgress: progress });

		return {
			roles: () => [...roles().keys()],
			readOnlyRoles: () => [...roles()].filter(([, role]) => !role.write).map(([name]) => name),
			start() {
				const base = run.state().base;
				if (!base) throw new Error(`Herder run ${runId} has no base commit.`);
				vcs.updateRef(baseRef(runId), base, null);
				vcs.updateRef(integrationRef(runId), base, null);
			},
			step: (prompt, opts, signal) => createStepExecutor(stepDeps(combine(signal))).run(prompt, opts),
			integrate: (source, opts, signal, report) => integrator(combine(signal)).integrate(source, opts, { onCheck: (id) => report?.(integrateCheckLabel(opts.task, id)) }),
			async check(request, signal, report) {
				const all = goal().checks;
				const specs = request.checks ? resolveCheckSpecs(all, request.checks, (id) => `Unknown check id ${id}.`) : all;
				const commit = request.commit ? vcs.resolve(request.commit) : requireIntegrationHead(vcs, runId, `Herder run ${runId} has no integration ref.`);
				return runChecksInWorktree(specs, { runId, vcs, store: run, slot: CHECK_SLOT, commit, purpose: "manual", signal: combine(signal), activeSlots: activeCheckSlots, onCheck: (id) => report?.(`checking ${id}`), onProgress: progress });
			},
			verify: (signal, report) => verifyRun({ runId, store: run, vcs, runner: env.runner(), roles: roles(), checks: goal().checks, limits: options.limits, signal: combine(signal), onProgress: progress, onStage: (stage) => report?.(`verifying · ${stage}`) }),
			deliver(request, confirm, signal, report) {
				const { checks, title } = goal();
				return deliver({ runId, store: run, vcs, runner: env.runner(), roles: roles(), checks, title, signal: combine(signal), onProgress: progress, onStage: (stage) => report?.(`delivering · ${stage}`), confirm }, request);
			},
			launch(request, live) {
				const base = integrator(env.signal);
				return launchScript({
					...stepDeps(env.signal), onActivity: live?.activity ?? env.onActivity, onPhase: live?.phase, onLog: live?.log,
					integrator: {
						async integrate(source, opts, ctx) {
							const op = live?.integrate(opts.task);
							try { return await base.integrate(source, opts, { ...ctx, onCheck: (id) => op?.update(integrateCheckLabel(opts.task, id)) }); }
							finally { op?.end(); }
						},
					},
				}, request);
			},
			abandon(reason) {
				run.journal.append({ t: "run.finished", status: "abandoned", reason });
				try { cleanupRun(vcs, vcs.commonDir(), runId); } catch (error) { return cleanupWarning(runId, error); } finally { progress(); }
			},
		};
	};
}

export const createRuntime: RuntimeFactory = createRuntimeFactory();
