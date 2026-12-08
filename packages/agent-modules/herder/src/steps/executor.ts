import { existsSync } from "node:fs";
import { runChecks } from "../checks/runner.ts";
import { INLINE_TEXT_LIMIT, LIMITS } from "../config.ts";
import { stepKey, type Occurrences } from "../journal/keys.ts";
import { stepRef, worktreePath } from "../run/paths.ts";
import type { RunStore } from "../run/store.ts";
import { AgentError, noFaults } from "../types.ts";
import type {
	AgentOptions, AgentRunner, AgentRunResult, CheckResult, CheckSpec, ErrorClass, FaultPoint, Faults, Limits,
	RoleDefinition, StepCompletedEvent, StepResult, StepSessionInfo, Vcs,
} from "../types.ts";
import { combineSignals, errorMessage, requireIntegrationHead } from "../utils.ts";
import { lookupStep, resolveIdentity, stepMessage, TRAILER_REPLY, type StepIdentity } from "./cache.ts";
import { acquireReadOnlyWorktree, acquireWriteWorktree, resetOrRecreateWorktree } from "./worktrees.ts";

export interface StepActivity {
	key: string; label: string; phase?: string; task?: string; state: "running" | "settled";
	phaseIsGlobal?: boolean; stage?: string; role?: string; prompt?: string; attempt?: number;
	startedAt?: number; session?: object; status?: StepResult["status"];
}
export interface StepDeps {
	runId: string; store: RunStore; vcs: Vcs; runner: AgentRunner;
	roles: ReadonlyMap<string, RoleDefinition>; checks: readonly CheckSpec[];
	limits?: Limits; faults?: Faults; maxAgents?: number; signal?: AbortSignal;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	onProgress?: () => void; onActivity?: (activity: StepActivity) => void;
}
export interface LaunchStats { reused: number; changed: number; new: number }
interface StepContext {
	launch?: number; occurrences?: Occurrences; base?: () => string;
	phase?: () => string | undefined; stats?: LaunchStats; signal?: AbortSignal;
}
interface StepExecutor { run(prompt: string, opts?: AgentOptions, ctx?: StepContext): Promise<StepResult> }
interface Failure { errorClass: ErrorClass | "stopped"; message: string; transcriptRef?: string; session?: StepSessionInfo }

const ADOPTED_TEXT = "Adopted from the step's commit after an interrupted run; the agent's reply was not recorded.";
const READ_ONLY_WARNING = "The read-only step changed files; the changes were discarded.";
const USAGE_LIMITED = "a usage limit was reached earlier in this launch; no new agents start";
const ACTIVITY_INTERVAL_MS = 1_000;

class Crash {
	readonly error: unknown;
	constructor(error: unknown) { this.error = error; }
}

const sessionFields = (session: StepSessionInfo | undefined): { sessionId?: string; sessionFile?: string } =>
	!session || (session.file !== undefined && !existsSync(session.file))
		? {}
		: { sessionId: session.id, ...(session.file !== undefined && { sessionFile: session.file }) };

const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
	if (signal?.aborted) return reject(signal.reason);
	const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
	const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
	signal?.addEventListener("abort", onAbort, { once: true });
});

const stoppedResult = (key: string): StepResult => ({ status: "stopped", key, reused: false });
const failedResult = (key: string, errorClass: ErrorClass, message: string): StepResult =>
	({ status: "failed", key, error: { class: errorClass, message }, reused: false });

export function createStepExecutor(deps: StepDeps): StepExecutor {
	const { runId, store, vcs, runner } = deps;
	const limits = deps.limits ?? LIMITS, faults = deps.faults ?? noFaults, sleep = deps.sleep ?? defaultSleep;
	const cap = Math.min(deps.maxAgents ?? Infinity, limits.agentsPerRun);
	const inflight = new Map<string, { fingerprint: string; promise: Promise<StepResult> }>();
	const launchIds = new WeakMap<Occurrences, Map<string, string>>();
	const usageLimited = new Set<number>();

	const hit = (point: FaultPoint, key: string) => { try { faults.hit(point, key); } catch (error) { throw new Crash(error); } };
	const progress = () => { try { deps.onProgress ? deps.onProgress() : store.renderProgress(); } catch {} };
	const activity = (value: StepActivity) => { try { deps.onActivity?.(value); } catch {} };
	const removeWorktree = (path: string) => { try { vcs.removeWorktree(path); } catch {} };
	const storedText = (text: string) => text.length <= INLINE_TEXT_LIMIT ? { text } : { textRef: store.outputs.put(text) };

	const runGates = async (gates: readonly CheckSpec[], path: string, commit: string, key: string, signal: AbortSignal, onCheck?: (id: string) => void) => {
		const results = await runChecks(gates, { cwd: path, commit, outputs: store.outputs, signal, onCheck });
		for (const { id, exitCode, timedOut, durationMs, logRef, tail } of results) {
			store.journal.append({ t: "check.completed", checkId: id, commit, exitCode, timedOut, durationMs, logRef, tail, purpose: "gate", key });
		}
		return results;
	};

	const readReply = (commit: string): AgentRunResult | undefined => {
		try {
			const ref = vcs.trailers(commit)[TRAILER_REPLY.toLowerCase()];
			const reply = ref ? JSON.parse(store.outputs.read(ref)) as AgentRunResult : undefined;
			return typeof reply?.text === "string" ? reply : undefined;
		} catch { return undefined; }
	};

	function fromCompletion(event: StepCompletedEvent, reused: boolean, text?: string): StepResult {
		const body = text ?? event.text ?? (event.textRef ? store.outputs.read(event.textRef) : undefined);
		return {
			status: event.status, key: event.key, reused,
			...(body !== undefined && { text: body }), ...(event.data !== undefined && { data: event.data }),
			...(event.commit !== undefined && { commit: event.commit }), ...(event.checks !== undefined && { checks: event.checks }),
			...(event.warning !== undefined && { warning: event.warning }),
		};
	}

	function recordCompletion(input: {
		key: string; fingerprint: string; status: StepCompletedEvent["status"]; text: string; reused: boolean;
		data?: unknown; commit?: string; ref?: string; checks?: CheckResult[]; usage?: AgentRunResult["usage"];
		warning?: string; transcriptRef?: string; session?: StepSessionInfo;
	}): StepResult {
		const { key, fingerprint, status, text, reused, data, commit, ref, checks, usage, warning, transcriptRef, session } = input;
		const event = store.journal.append({
			t: "step.completed", key, fingerprint, status, ...storedText(text), data, commit, ref, checks, usage, warning, transcriptRef, ...sessionFields(session),
		});
		progress();
		return fromCompletion(event, reused, text);
	}

	async function adopt(key: string, identity: StepIdentity, commit: string, reply: AgentRunResult | undefined, signal: AbortSignal, opts: AgentOptions, ctx: StepContext): Promise<StepResult> {
		let checks: CheckResult[] | undefined;
		if (identity.gates.length > 0) {
			const lease = acquireWriteWorktree(vcs, runId, commit);
			const phase = opts.phase ?? ctx.phase?.();
			const view = { key, label: opts.label ?? key, phase, task: opts.task, role: identity.role.name, ...(opts.phase === undefined && phase !== undefined && { phaseIsGlobal: true }) };
			let status: StepResult["status"] = "failed";
			try {
				checks = await runGates(identity.gates, lease.path, commit, key, signal, (id) => activity({ ...view, state: "running", stage: `gate ${id}` }));
				status = checks.some((c) => !c.passed) ? "gate_failed" : "ok";
			} catch (error) {
				if (signal.aborted) { status = "stopped"; return stoppedResult(key); }
				throw error;
			} finally {
				activity({ ...view, state: "settled", status });
				lease.release();
			}
		}
		const status = checks?.some((c) => !c.passed) ? "gate_failed" : "ok";
		return recordCompletion({
			key, fingerprint: identity.fingerprint, status, text: reply?.text ?? ADOPTED_TEXT, reused: true,
			data: reply?.data, commit, ref: stepRef(runId, key), checks, usage: reply?.usage, transcriptRef: reply?.transcriptRef,
		});
	}

	async function live(prompt: string, opts: AgentOptions, ctx: StepContext, identity: StepIdentity, key: string, occurrence: number, signal: AbortSignal): Promise<StepResult> {
		const { fingerprint, role, write, base, gates } = identity;
		const ref = stepRef(runId, key), useWriteSlot = write || gates.length > 0;
		const label = opts.label ?? key, phase = opts.phase ?? ctx.phase?.(), phaseIsGlobal = opts.phase === undefined && phase !== undefined;
		let stage: string | undefined;
		let current: { attempt: number; startedAt: number; session?: object } | undefined;

		const running = (attempt: number, update?: { session: object | undefined }) => {
			if (current?.attempt !== attempt) current = { attempt, startedAt: Date.now() };
			if (update) current = { attempt, startedAt: current.startedAt, ...(update.session && { session: update.session }) };
			const { startedAt, session } = current;
			activity({ key, label, phase, ...(phaseIsGlobal && { phaseIsGlobal }), ...(stage && { stage }), task: opts.task, state: "running", role: role.name, prompt, attempt, startedAt, ...(session && { session }) });
		};
		const failed = (attempt: number, failure: Failure, final: boolean) => {
			store.journal.append({ t: "step.failed", key, fingerprint, attempt, errorClass: failure.errorClass, message: failure.message, final, transcriptRef: failure.transcriptRef, ...sessionFields(failure.session) });
			progress();
		};
		const stopped = (attempt: number): StepResult => {
			if (attempt > 1) failed(attempt, { errorClass: "stopped", message: String(signal.reason ?? "stopped") }, true);
			return stoppedResult(key);
		};
		const failureOf = (error: unknown, session?: StepSessionInfo): Failure => {
			if (signal.aborted) return { errorClass: "stopped", message: error instanceof Error ? error.message : String(signal.reason ?? "stopped"), session };
			const message = errorMessage(error);
			return error instanceof AgentError ? { errorClass: error.errorClass, message, transcriptRef: error.transcriptRef, session } : { errorClass: "fatal", message, session };
		};

		async function attempt(number: number): Promise<StepResult | Failure> {
			stage = undefined;
			let session: StepSessionInfo | undefined;
			const writeLease = useWriteSlot ? acquireWriteWorktree(vcs, runId, base) : undefined;
			const lease = writeLease ?? acquireReadOnlyWorktree(vcs, runId, base);
			const { path } = lease;
			const kept = (error: unknown, commit: string | null): Failure => {
				const result = failureOf(error, session), where = `${path}${commit ? `, commit ${commit}` : ""}`;
				try {
					writeLease!.quarantine(`step ${key} attempt ${number}: ${result.message}${commit ? `\ncommit ${commit}` : ""}`);
					return { ...result, message: `${result.message}; work kept at ${where} (slot quarantined)` };
				} catch (quarantineError) {
					return { ...result, message: `${result.message}; work left at ${where}, but the slot could not be quarantined (${errorMessage(quarantineError)}) and may be reset` };
				}
			};
			try {
				store.journal.append({ t: "step.started", key, id: identity.id, occurrence, fingerprint, attempt: number, role: role.name, write, base, task: opts.task, launch: ctx.launch, label: opts.label, phase });
				running(number);
				let last = 0;
				const onEvent = () => { const now = Date.now(); if (now - last >= ACTIVITY_INTERVAL_MS) { last = now; running(number); } };
				const reply = await runner.run({
					role, prompt, cwd: path, schema: opts.schema, signal, onEvent, effort: opts.effort,
					onLiveSession: (s) => running(number, { session: s }),
					timeoutMs: opts.timeoutMs ?? limits.timeoutMs, stallMs: opts.stallMs ?? limits.stallMs,
					step: { key, id: identity.id, task: opts.task, attempt: number, launch: ctx.launch },
					onSession: (info) => { session = info; },
				});
				hit("after-agent", key);
				let commit: string | null = null, warning: string | undefined;
				if (write) {
					const { text, data, usage, transcriptRef } = reply;
					try {
						const replyRef = store.outputs.put(JSON.stringify({ text, data, usage, transcriptRef }));
						commit = vcs.snapshot(path, stepMessage(key, fingerprint, replyRef), base);
						if (commit) { hit("after-commit", key); vcs.updateRef(ref, commit, null); hit("after-ref", key); }
					} catch (error) {
						if (error instanceof Crash) throw error;
						return kept(error, commit);
					}
				} else if (!vcs.isClean(path) || vcs.worktreeHead(path) !== base) {
					warning = READ_ONLY_WARNING;
					if (gates.length > 0) resetOrRecreateWorktree(vcs, path, base);
				}
				const checks = gates.length > 0 ? await runGates(gates, path, commit ?? base, key, signal, (id) => { stage = `gate ${id}`; running(number); }) : undefined;
				const status = checks?.some((c) => !c.passed) ? "gate_failed" : write && !commit ? "no_changes" : "ok";
				const result = recordCompletion({
					key, fingerprint, status, text: reply.text, reused: false, data: reply.data,
					commit: commit ?? undefined, ref: commit ? ref : undefined, checks, usage: reply.usage,
					warning, transcriptRef: reply.transcriptRef, session,
				});
				hit("after-journal", key);
				return result;
			} catch (error) {
				if (error instanceof Crash) throw error;
				return failureOf(error, session);
			} finally {
				lease.release();
			}
		}

		hit("before-worktree", key);
		let retries = 0, restarts = 0;
		for (let number = 1; ; number++) {
			if (signal.aborted) return stopped(number);
			if (number === 1 && store.state().liveAgentStarts >= cap) throw new Error(`agent cap reached: this run has started ${cap} agents`);
			if (number > 1 && ctx.launch !== undefined && usageLimited.has(ctx.launch)) {
				failed(number, { errorClass: "usage_limit", message: USAGE_LIMITED }, true);
				return failedResult(key, "usage_limit", USAGE_LIMITED);
			}
			const outcome = await attempt(number);
			if (!("errorClass" in outcome)) return outcome;
			if (outcome.errorClass === "stopped") { failed(number, outcome, true); return stoppedResult(key); }
			const backoff = outcome.errorClass === "transient" || outcome.errorClass === "rate_limit" ? limits.retryBackoffMs[retries] : undefined;
			const restart = outcome.errorClass === "stall" && restarts < limits.stallRestarts;
			const final = backoff === undefined && !restart;
			failed(number, outcome, final);
			if (final) {
				if (outcome.errorClass === "usage_limit" && ctx.launch !== undefined) usageLimited.add(ctx.launch);
				return failedResult(key, outcome.errorClass, outcome.message);
			}
			if (backoff !== undefined) {
				retries++;
				try { await sleep(backoff, signal); } catch { return stopped(number + 1); }
			} else restarts++;
		}
	}

	async function execute(prompt: string, opts: AgentOptions, ctx: StepContext, identity: StepIdentity, key: string, occurrence: number): Promise<StepResult> {
		const signal = combineSignals(deps.signal, ctx.signal) ?? new AbortController().signal;
		const ref = stepRef(runId, key);
		const found = lookupStep(store.state(), vcs, ref, key, identity, opts.fresh === true);
		const stats = ctx.stats;
		if (found.kind === "hit" || found.kind === "adopt") {
			const path = worktreePath(vcs.commonDir(), runId, `step-${key}`);
			if (existsSync(path)) removeWorktree(path);
		}
		if (found.kind === "hit") { if (stats) stats.reused++; return fromCompletion(found.completion, true); }
		const reply = found.kind === "adopt" ? readReply(found.commit) : undefined;
		if (found.kind === "adopt" && (reply || opts.schema === undefined)) {
			if (stats) stats.reused++;
			return adopt(key, identity, found.commit, reply, signal, opts, ctx);
		}
		if (stats) found.changed ? stats.changed++ : stats.new++;
		if (ctx.launch !== undefined && usageLimited.has(ctx.launch)) return failedResult(key, "usage_limit", USAGE_LIMITED);
		if (signal.aborted) return stoppedResult(key);
		if (found.kind === "adopt" || found.staleRef) vcs.deleteRefs(ref);
		let status: StepResult["status"] | undefined;
		try {
			const result = await live(prompt, opts, ctx, identity, key, occurrence, signal);
			status = result.status;
			return result;
		} finally {
			status ??= signal.aborted ? "stopped" : "failed";
			activity({ key, label: opts.label ?? key, phase: opts.phase ?? ctx.phase?.(), task: opts.task, state: "settled", role: identity.role.name, status });
		}
	}

	return {
		async run(prompt, opts = {}, ctx = {}) {
			const base = opts.base !== undefined ? vcs.resolve(opts.base) : ctx.base?.() ?? requireIntegrationHead(vcs, runId);
			const identity = resolveIdentity(prompt, opts, deps.roles, deps.checks, base);
			if (ctx.occurrences) {
				let ids = launchIds.get(ctx.occurrences);
				if (!ids) launchIds.set(ctx.occurrences, ids = new Map());
				const seen = ids.get(identity.id);
				if (seen !== undefined && seen !== identity.fingerprint) {
					const which = identity.explicitId ? `step id ${JSON.stringify(identity.id)}` : `the implicit step id ${identity.id}`;
					throw new Error(`${which} is already used in this launch by a call with different inputs (base, gates, schema, or write mode); implicit ids derive from the role and prompt only, so give each distinct agent() call its own explicit id`);
				}
				ids.set(identity.id, identity.fingerprint);
			}
			const occurrence = ctx.occurrences?.next(identity.id, identity.fingerprint) ?? 0;
			const key = stepKey(identity.id, occurrence);
			const running = inflight.get(key);
			if (running) {
				if (running.fingerprint !== identity.fingerprint) throw new Error(`step ${key} is already running with different inputs`);
				if (ctx.stats) ctx.stats.reused++;
				return running.promise;
			}
			const promise = execute(prompt, opts, ctx, identity, key, occurrence)
				.catch((error: unknown) => { throw error instanceof Crash ? error.error : error; })
				.finally(() => inflight.delete(key));
			inflight.set(key, { fingerprint: identity.fingerprint, promise });
			return promise;
		},
	};
}
