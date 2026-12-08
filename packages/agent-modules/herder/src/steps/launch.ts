import { existsSync, readFileSync } from "node:fs";
import { DEFAULT_ROLE, LIMITS } from "../config.ts";
import type { IntegrateContext } from "../integrate/integrate.ts";
import { Occurrences, sha256Hex } from "../journal/keys.ts";
import type { IntegrateOptions, IntegrateResult, LaunchStatus, StepResult, WorkflowBridge } from "../types.ts";
import { requireIntegrationHead } from "../utils.ts";
import { runScript } from "../workflow/sandbox.ts";
import { createStepExecutor, type LaunchStats, type StepDeps } from "./executor.ts";
import { healRunWorktrees } from "./worktrees.ts";

export interface LaunchDeps extends StepDeps {
	integrator: { integrate(source: StepResult | string, opts: IntegrateOptions, ctx?: IntegrateContext): Promise<IntegrateResult> };
	onLog?: (message: string) => void;
	onPhase?: (title: string) => void;
}
export interface LaunchRequest { source: string; args?: unknown; resume?: number }
export interface LaunchOutcome { launch: number; status: LaunchStatus; value?: unknown; error?: string; reused: number; changed: number; new: number; resultRef?: string }
export interface LaunchHandle { readonly launch: number; readonly done: Promise<LaunchOutcome>; stop(reason?: string): void }

interface Prepared { base: string; phase: string | undefined }
const active = new Set<string>();

export function launchScript(deps: LaunchDeps, request: LaunchRequest): LaunchHandle {
	const { store, vcs, runId } = deps, runDir = store.paths.dir;
	if (active.has(runDir)) throw new Error(`run ${runId} already has a script launch in progress; stop it first`);
	const state = store.state();
	let head: string;
	if (request.resume !== undefined) {
		const record = state.launches.get(request.resume);
		if (!record) throw new Error(`cannot resume launch ${request.resume}: run ${runId} has no such launch`);
		head = record.launched.head;
	} else head = requireIntegrationHead(vcs, runId);

	active.add(runDir);
	let launch: number;
	try {
		healRunWorktrees(vcs, runId);
		launch = store.writeScript(request.source).launch;
		if (existsSync(store.paths.plan)) {
			const sha256 = sha256Hex(readFileSync(store.paths.plan));
			if (sha256 !== state.planSha256) store.journal.append({ t: "plan.updated", sha256 });
		}
		store.journal.append({ t: "script.launched", launch, scriptSha256: sha256Hex(request.source), args: request.args, head, resumes: request.resume });
	} catch (error) {
		active.delete(runDir);
		throw error;
	}

	const controller = new AbortController(), stats: LaunchStats = { reused: 0, changed: 0, new: 0 };
	const occurrences = new Occurrences(), executor = createStepExecutor(deps), pending = new Set<Promise<unknown>>();
	const track = <T>(p: Promise<T>): Promise<T> => { pending.add(p); const done = () => pending.delete(p); p.then(done, done); return p; };
	let logicalHead = head, phase: string | undefined;
	const bridge: WorkflowBridge = {
		prepare: (): Prepared => ({ base: logicalHead, phase }),
		agent(prompt, opts, prepared) {
			const at = (prepared as Prepared | undefined) ?? { base: logicalHead, phase };
			return track(executor.run(prompt, opts, { launch, occurrences, base: () => at.base, phase: () => at.phase, stats, signal: controller.signal }));
		},
		async integrate(source, opts) {
			const result = await track(deps.integrator.integrate(source, opts, { from: logicalHead, signal: controller.signal }));
			if (result.status === "integrated" && result.head) logicalHead = result.head;
			return result;
		},
		log: (message) => deps.onLog?.(message),
		phase(title) { phase = title; deps.onPhase?.(title); },
	};
	const script = runScript({
		source: request.source, args: request.args, bridge, limits: deps.limits ?? LIMITS,
		writes: (role, write) => write ?? deps.roles.get(role ?? DEFAULT_ROLE)?.write ?? false,
		onSettle: () => controller.abort("the script settled"),
	});
	const stop = (reason?: string) => { controller.abort(reason ?? "stopped"); script.stop(reason); };
	const onAbort = () => stop("the run was stopped");
	if (deps.signal?.aborted) onAbort();
	else deps.signal?.addEventListener("abort", onAbort, { once: true });

	const done = (async (): Promise<LaunchOutcome> => {
		try {
			const outcome = await script.done;
			await Promise.allSettled([...pending]);
			const resultRef = outcome.value === undefined ? undefined : store.outputs.put(JSON.stringify(outcome.value));
			store.journal.append({ t: "script.settled", launch, status: outcome.status, ...stats, resultRef, error: outcome.error });
			try { deps.onProgress ? deps.onProgress() : store.renderProgress(); } catch {}
			return {
				launch, status: outcome.status, ...stats,
				...(outcome.value !== undefined && { value: outcome.value }),
				...(resultRef !== undefined && { resultRef }),
				...(outcome.error !== undefined && { error: outcome.error }),
			};
		} finally {
			deps.signal?.removeEventListener("abort", onAbort);
			active.delete(runDir);
		}
	})();
	return { launch, done, stop };
}
