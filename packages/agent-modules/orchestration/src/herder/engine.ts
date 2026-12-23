import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { ExtensionContext, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ProposeOnlyPolicyStore } from "../../../host-context.ts";
import { resolveRole } from "../roles.ts";
import type { WorkerRuntime } from "../runtime.ts";
import { checkSchema, validateSchema } from "../structured.ts";
import { classifyProviderError, type RoleDefinition, type ThinkingLevel, WorkerExecutionError, type WorkerUsage } from "../types.ts";
import { GitError, hasHerderTrailer, RefConflictError, repositoryName, savedProjectName, type Vcs } from "../vcs.ts";
import {
	acquireReadOnlyWorktree,
	acquireWriteWorktree,
	clearRunWorktreeState,
	healRunWorktrees,
	resetOrRecreateWorktree,
	worktreePath,
} from "../worktree.ts";
import { appendConvergence, type Criterion, hashGoal, parseGoal } from "./artifacts.ts";
import { runChecks, runChecksInWorktree } from "./checks.ts";
import {
	type AgentOptions,
	type CheckResult,
	type CheckSpec,
	type CriterionResult,
	type CriterionStatus,
	cleanupWarning,
	combineSignals,
	curatedRef,
	DEFAULT_ROLE,
	type DeliveryCompletedEvent,
	type DeliveryMode,
	type DeliveryStartedEvent,
	errorMessage,
	type FaultPoint,
	type Faults,
	failedCheckIds,
	type Gap,
	gateFailedError,
	type HerderErrorClass,
	INLINE_TEXT_LIMIT,
	INTEGRATE_OPTION_KEYS,
	type IntegrateOptions,
	type IntegrateResult,
	integrationKey,
	integrationRef,
	type JournalInput,
	LIMITS,
	type Limits,
	noFaults,
	normalizeThinkingEffort,
	Occurrences,
	refPrefix,
	requireIntegrationHead,
	resolveCheckSpecs,
	runPaths,
	type StepCompletedEvent,
	type StepResult,
	type StepStatus,
	sha256Hex,
	shortSha12,
	stableJson,
	stepFingerprint,
	stepId,
	stepKey,
	stepRef,
	TRAILER_FINGERPRINT,
	TRAILER_REPLY,
	TRAILER_STEP,
	VERIFIER_DIFF_LINES,
	type Verdict,
} from "./config.ts";
import { findCompletion, findGateFailedCommit, findIntegration, type RunState, type RunStore, writeAtomic } from "./journal.ts";

// ---------------------------------------------------------------------------
// Shared Engine Helpers

const AUTH_ERROR_RE = /\b(?:401|403|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication|not authenticated|login required)\b/i;

function classifyHerderError(errorClass: HerderErrorClass | undefined, message: string): HerderErrorClass {
	if (errorClass && errorClass !== "fatal") return errorClass;
	if (AUTH_ERROR_RE.test(message)) return "auth";
	return errorClass ?? classifyProviderError(message);
}

function resolveRepoLabel(vcs: Vcs, explicit?: string): string {
	if (explicit) return explicit;
	try {
		const common = vcs.commonDir();
		return savedProjectName(common) ?? repositoryName(common) ?? basename(vcs.topLevel());
	} catch {
		return basename(vcs.topLevel());
	}
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolvePromise, reject) => {
		if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise();
		}, ms);
		timer.unref?.();
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error("aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});

// ---------------------------------------------------------------------------
// 1. Step Caching & Native Step Executor (`WorkerRuntime`)

export interface StepIdentity {
	id: string;
	explicitId: boolean;
	fingerprint: string;
	role: RoleDefinition;
	write: boolean;
	base: string;
	gates: CheckSpec[];
}

export function resolveStepIdentity(
	prompt: string,
	opts: AgentOptions,
	roles: ReadonlyMap<string, RoleDefinition>,
	checks: readonly CheckSpec[],
	base: string,
): StepIdentity {
	if (typeof prompt !== "string" || !prompt.trim()) throw new Error("step needs a non-empty prompt");
	const name = opts.role ?? DEFAULT_ROLE;
	const defined = resolveRole(roles, name);
	if (!defined) throw new Error(`unknown role ${JSON.stringify(name)}; known roles: ${[...roles.keys()].sort().join(", ")}`);
	if (opts.write === true && !defined.write) {
		throw new Error(`role ${JSON.stringify(defined.name)} is read-only; it cannot run with write: true`);
	}
	const write = opts.write ?? defined.write;
	const gateIds = opts.gate === undefined ? [] : typeof opts.gate === "string" ? [opts.gate] : opts.gate;
	const gates = resolveCheckSpecs(
		checks,
		gateIds,
		(id, known) => `unknown gate ${JSON.stringify(id)}; the goal's checks are: ${known || "(none)"}`,
	);
	if (opts.id !== undefined && (typeof opts.id !== "string" || !opts.id.trim())) {
		throw new Error("step id must be a non-empty string");
	}
	if (opts.schema !== undefined) {
		const problems = checkSchema(opts.schema);
		if (problems.length) throw new Error(`invalid step schema: ${problems.join("; ")}`);
	}
	const role = write === defined.write ? defined : { ...defined, write };
	const fingerprint = stepFingerprint({
		kind: "agent",
		role: defined.name,
		roleSha: defined.sha256,
		prompt,
		schema: opts.schema,
		write,
		base,
		gates,
	});
	return {
		id: opts.id ?? stepId("agent", defined.name, prompt),
		explicitId: opts.id !== undefined,
		fingerprint,
		role,
		write,
		base,
		gates,
	};
}

type StepLookup =
	| { kind: "hit"; completion: StepCompletedEvent }
	| { kind: "adopt"; commit: string; changed: boolean }
	| { kind: "miss"; changed: boolean; staleRef: boolean };

async function adoptableCommit(vcs: Vcs, commit: string, key: string, fingerprint: string, base: string): Promise<boolean> {
	const [parents, trailers] = await Promise.all([vcs.parentsOf(commit), vcs.trailers(commit)]);
	return (
		parents.length === 1 &&
		parents[0] === base &&
		trailers[TRAILER_FINGERPRINT.toLowerCase()] === fingerprint &&
		trailers[TRAILER_STEP.toLowerCase()] === key
	);
}

async function lookupStep(
	state: RunState,
	vcs: Vcs,
	ref: string,
	key: string,
	identity: StepIdentity,
	fresh: boolean,
): Promise<StepLookup> {
	const { fingerprint, base } = identity;
	const current = await vcs.readRef(ref);
	const record = state.steps.get(key);
	const latest = record?.completed ?? record?.started ?? record?.failed;
	const changed = latest !== undefined && latest.fingerprint !== fingerprint;
	if (fresh) return { kind: "miss", changed, staleRef: current !== null };
	const completion = findCompletion(state, key, fingerprint);
	if (completion && (completion.commit === undefined || current === completion.commit)) return { kind: "hit", completion };
	if (current !== null && !completion && (await adoptableCommit(vcs, current, key, fingerprint, base))) {
		return { kind: "adopt", commit: current, changed };
	}
	return { kind: "miss", changed, staleRef: current !== null };
}

const stepCommitMessage = (key: string, fingerprint: string, replyRef?: string) =>
	`herder step ${key}\n\n${TRAILER_STEP}: ${key}\n${TRAILER_FINGERPRINT}: ${fingerprint}\n${replyRef === undefined ? "" : `${TRAILER_REPLY}: ${replyRef}\n`}`;

export interface HerderStepUpdate {
	stepId: string;
	label: string;
	role: string;
	task?: string;
	phase?: string;
	status: string;
	running: boolean;
	attempt?: number;
	workerId?: string;
	sessionId?: string;
	summary?: string;
	stage?: string;
	worktreeBranch?: string;
}

export interface HerderStepExecutorDeps {
	runId: string;
	store: RunStore;
	vcs: Vcs;
	runtime: WorkerRuntime;
	ownerSessionId: string;
	ownerSessionFile?: string;
	repo?: string;
	roles: ReadonlyMap<string, RoleDefinition>;
	checks: readonly CheckSpec[];
	modelRuntime?: ModelRuntime;
	settingsManager?: SettingsManager;
	agentDir?: string;
	parentCtx?: ExtensionContext;
	limits?: Limits;
	faults?: Faults;
	maxAgents?: number;
	signal?: AbortSignal;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	onProgress?: () => void;
	onStepUpdate?: (update: HerderStepUpdate) => void;
	proposeOnly?: ProposeOnlyPolicyStore;
	/** Optional host route selector invoked per fresh step attempt (used by Foreman mode for writing steps). */
	selectWorkerRoute?: (
		role: RoleDefinition,
		write: boolean,
		signal: AbortSignal,
	) => Promise<{ model: string; thinking?: ThinkingLevel } | undefined>;
}

export interface LaunchStats {
	reused: number;
	changed: number;
	new: number;
}

export interface StepRunContext {
	launch?: number;
	occurrences?: Occurrences;
	base?: () => string;
	phase?: () => string | undefined;
	stats?: LaunchStats;
	signal?: AbortSignal;
}

export interface HerderStepExecutor {
	run(prompt: string, opts?: AgentOptions, ctx?: StepRunContext): Promise<StepResult>;
}

interface StoredReply {
	text: string;
	data?: unknown;
	usage?: WorkerUsage;
	transcriptRef?: string;
}

interface StepSessionInfo {
	id: string;
	file?: string;
}

interface StepFailure {
	errorClass: HerderErrorClass | "stopped";
	message: string;
	transcriptRef?: string;
	session?: StepSessionInfo;
}

const ADOPTED_TEXT = "Adopted from the step's commit after an interrupted run; the agent's reply was not recorded.";
const READ_ONLY_WARNING = "The read-only step changed files; the changes were discarded.";
const USAGE_LIMITED = "a usage limit was reached earlier in this launch; no new agents start";

class Crash {
	readonly error: unknown;
	constructor(error: unknown) {
		this.error = error;
	}
}

const sessionFields = (session: StepSessionInfo | undefined): { sessionId?: string; sessionFile?: string } =>
	!session
		? {}
		: session.file !== undefined && existsSync(session.file)
			? { sessionId: session.id, sessionFile: session.file }
			: { sessionId: session.id };

const stoppedStepResult = (key: string): StepResult => ({ status: "stopped", key, reused: false });
const failedStepResult = (key: string, errorClass: HerderErrorClass, message: string): StepResult => ({
	status: "failed",
	key,
	error: { class: errorClass, message },
	reused: false,
});

export function createHerderStepExecutor(deps: HerderStepExecutorDeps): HerderStepExecutor {
	const { runId, store, vcs, runtime, ownerSessionId, ownerSessionFile } = deps;
	const repo = resolveRepoLabel(vcs, deps.repo);
	const limits = deps.limits ?? LIMITS;
	const faults = deps.faults ?? noFaults;
	const sleep = deps.sleep ?? defaultSleep;
	const cap = Math.min(deps.maxAgents ?? Infinity, limits.agentsPerRun);
	const inflight = new Map<string, { fingerprint: string; promise: Promise<StepResult> }>();
	const launchIds = new WeakMap<Occurrences, Map<string, string>>();
	const usageLimited = new Set<number>();

	const hit = (point: FaultPoint, key: string) => {
		try {
			faults.hit(point, key);
		} catch (error) {
			throw new Crash(error);
		}
	};
	const progress = () => {
		try {
			if (deps.onProgress) deps.onProgress();
			else void store.renderProgressAsync().catch(() => {});
		} catch {}
	};
	const emitUpdate = (update: HerderStepUpdate) => {
		try {
			deps.onStepUpdate?.(update);
		} catch {}
	};
	const storedText = (text: string) => (text.length <= INLINE_TEXT_LIMIT ? { text } : { textRef: store.outputs.put(text) });

	const runGates = async (
		gates: readonly CheckSpec[],
		path: string,
		commit: string,
		key: string,
		signal: AbortSignal,
		onCheck?: (id: string) => void,
	) => {
		const results = await runChecks(gates, {
			cwd: path,
			commit,
			outputs: store.outputs,
			signal,
			onCheck,
			proposeOnly: deps.proposeOnly ?? runtime.host?.proposeOnly,
		});
		for (const { id, exitCode, timedOut, durationMs, logRef, tail } of results) {
			store.journal.append({
				t: "check.completed",
				checkId: id,
				commit,
				exitCode,
				timedOut,
				durationMs,
				logRef,
				tail,
				purpose: "gate",
				key,
			});
		}
		return results;
	};

	const readReply = async (commit: string): Promise<StoredReply | undefined> => {
		try {
			const ref = (await vcs.trailers(commit))[TRAILER_REPLY.toLowerCase()];
			const reply = ref ? (JSON.parse(store.outputs.read(ref)) as StoredReply) : undefined;
			return typeof reply?.text === "string" ? reply : undefined;
		} catch {
			return undefined;
		}
	};

	function fromCompletion(event: StepCompletedEvent, reused: boolean, text?: string): StepResult {
		const body = text ?? event.text ?? (event.textRef ? store.outputs.read(event.textRef) : undefined);
		return {
			status: event.status,
			key: event.key,
			reused,
			...(body !== undefined ? { text: body } : {}),
			...(event.data !== undefined ? { data: event.data } : {}),
			...(event.commit !== undefined ? { commit: event.commit } : {}),
			...(event.checks !== undefined ? { checks: event.checks } : {}),
			...(event.warning !== undefined ? { warning: event.warning } : {}),
		};
	}

	function recordCompletion(input: {
		key: string;
		fingerprint: string;
		status: StepCompletedEvent["status"];
		text: string;
		reused: boolean;
		data?: unknown;
		commit?: string;
		ref?: string;
		checks?: CheckResult[];
		usage?: WorkerUsage;
		warning?: string;
		transcriptRef?: string;
		session?: StepSessionInfo;
	}): StepResult {
		const { key, fingerprint, status, text, reused, data, commit, ref, checks, usage, warning, transcriptRef, session } = input;
		const event = store.journal.append({
			t: "step.completed",
			key,
			fingerprint,
			status,
			...storedText(text),
			...(data !== undefined ? { data } : {}),
			...(commit !== undefined ? { commit } : {}),
			...(ref !== undefined ? { ref } : {}),
			...(checks !== undefined ? { checks } : {}),
			...(usage !== undefined ? { usage } : {}),
			...(warning !== undefined ? { warning } : {}),
			...(transcriptRef !== undefined ? { transcriptRef } : {}),
			...sessionFields(session),
		});
		progress();
		return fromCompletion(event, reused, text);
	}

	async function adopt(
		key: string,
		identity: StepIdentity,
		commit: string,
		reply: StoredReply | undefined,
		signal: AbortSignal,
		opts: AgentOptions,
		ctx: StepRunContext,
	): Promise<StepResult> {
		let checks: CheckResult[] | undefined;
		const label = opts.label ?? key;
		const phase = opts.phase ?? ctx.phase?.();
		if (identity.gates.length > 0) {
			const lease = await acquireWriteWorktree(vcs, runId, commit);
			let status: StepStatus = "failed";
			try {
				checks = await runGates(identity.gates, lease.path, commit, key, signal, (id) =>
					emitUpdate({
						stepId: key,
						label,
						role: identity.role.name,
						task: opts.task,
						phase,
						status: "running",
						running: true,
						stage: `gate ${id}`,
					}),
				);
				status = checks.some((c) => !c.passed) ? "gate_failed" : "ok";
			} catch (error) {
				if (signal.aborted) {
					status = "stopped";
					return stoppedStepResult(key);
				}
				throw error;
			} finally {
				emitUpdate({
					stepId: key,
					label,
					role: identity.role.name,
					task: opts.task,
					phase,
					status,
					running: false,
				});
				await lease.release();
			}
		}
		const status = checks?.some((c) => !c.passed) ? "gate_failed" : "ok";
		return recordCompletion({
			key,
			fingerprint: identity.fingerprint,
			status,
			text: reply?.text ?? ADOPTED_TEXT,
			reused: true,
			data: reply?.data,
			commit,
			ref: stepRef(runId, key),
			checks,
			usage: reply?.usage,
			transcriptRef: reply?.transcriptRef,
		});
	}

	async function runLive(
		prompt: string,
		opts: AgentOptions,
		ctx: StepRunContext,
		identity: StepIdentity,
		key: string,
		occurrence: number,
		signal: AbortSignal,
	): Promise<StepResult> {
		const { fingerprint, role, write, base, gates } = identity;
		const ref = stepRef(runId, key);
		const useWriteSlot = write || gates.length > 0;
		const label = opts.label ?? key;
		const phase = opts.phase ?? ctx.phase?.();

		const journalFailure = (attempt: number, failure: StepFailure, final: boolean) => {
			store.journal.append({
				t: "step.failed",
				key,
				fingerprint,
				attempt,
				errorClass: failure.errorClass,
				message: failure.message,
				final,
				...(failure.transcriptRef !== undefined ? { transcriptRef: failure.transcriptRef } : {}),
				...sessionFields(failure.session),
			});
			progress();
		};

		const makeStopped = (attempt: number): StepResult => {
			if (attempt > 1) {
				journalFailure(attempt, { errorClass: "stopped", message: String(signal.reason ?? "stopped") }, true);
			}
			return stoppedStepResult(key);
		};

		const failureOf = (error: unknown, session?: StepSessionInfo): StepFailure => {
			if (signal.aborted) {
				return { errorClass: "stopped", message: error instanceof Error ? error.message : String(signal.reason ?? "stopped"), session };
			}
			const msg = errorMessage(error);
			const explicitClass = error instanceof WorkerExecutionError ? error.errorClass : undefined;
			return { errorClass: classifyHerderError(explicitClass, msg), message: msg, session };
		};

		async function runAttempt(attemptNumber: number): Promise<StepResult | StepFailure> {
			let session: StepSessionInfo | undefined;
			let workerId: string | undefined;
			const writeLease = useWriteSlot ? await acquireWriteWorktree(vcs, runId, base) : undefined;
			const lease = writeLease ?? (await acquireReadOnlyWorktree(vcs, runId, base));
			const { path } = lease;

			const keepQuarantined = async (error: unknown, commit: string | null): Promise<StepFailure> => {
				const result = failureOf(error, session);
				const where = `${path}${commit ? `, commit ${commit}` : ""}`;
				try {
					await writeLease!.quarantine(`step ${key} attempt ${attemptNumber}: ${result.message}${commit ? `\ncommit ${commit}` : ""}`);
					return { ...result, message: `${result.message}; work kept at ${where} (slot quarantined)` };
				} catch (quarantineError) {
					return {
						...result,
						message: `${result.message}; work left at ${where}, but the slot could not be quarantined (${errorMessage(quarantineError)}) and may be reset`,
					};
				}
			};

			try {
				store.journal.append({
					t: "step.started",
					key,
					id: identity.id,
					occurrence,
					fingerprint,
					attempt: attemptNumber,
					role: role.name,
					write,
					base,
					...(opts.task !== undefined ? { task: opts.task } : {}),
					...(ctx.launch !== undefined ? { launch: ctx.launch } : {}),
					...(opts.label !== undefined ? { label: opts.label } : {}),
					...(phase !== undefined ? { phase } : {}),
				});

				const selectedRoute = deps.selectWorkerRoute
					? await deps.selectWorkerRoute(role, write, signal)
					: undefined;
				const thinking = selectedRoute?.thinking ?? normalizeThinkingEffort(opts.effort);
				const handle = runtime.spawn({
					ownerSessionId,
					ownerSessionFile,
					kind: "herder",
					role: role.name,
					prompt,
					description: opts.task ?? opts.label ?? key,
					cwd: path,
					agentDir: deps.agentDir,
					sessionDir: store.paths.sessions,
					background: false,
					isolation: "inherit",
					...(selectedRoute?.model !== undefined ? { model: selectedRoute.model } : {}),
					...(thinking !== undefined ? { thinking } : {}),
					runId,
					stepId: key,
					structuredSchema: opts.schema,
					retainSession: false,
					notifyParent: false,
					timeoutMs: opts.timeoutMs ?? limits.timeoutMs,
					stallMs: opts.stallMs ?? limits.stallMs,
					signal,
					sessionLink: {
						kind: "herder-step",
						parentSessionId: ownerSessionId,
						...(ownerSessionFile !== undefined ? { parentSessionFile: ownerSessionFile } : {}),
						agentType: role.name,
						...((opts.task ?? opts.label) ? { description: opts.task ?? opts.label } : {}),
						herder: {
							runId,
							stepKey: key,
							stepId: identity.id,
							...(opts.task !== undefined ? { task: opts.task } : {}),
							role: role.name,
							attempt: attemptNumber,
							...(ctx.launch !== undefined ? { launch: ctx.launch } : {}),
							repo,
						},
					},
					parentCtx: deps.parentCtx,
					modelRuntime: deps.modelRuntime,
					settingsManager: deps.settingsManager,
				});
				workerId = handle.workerId;

				emitUpdate({
					stepId: key,
					label,
					role: role.name,
					task: opts.task,
					phase,
					status: "running",
					running: true,
					attempt: attemptNumber,
					workerId,
				});

				const execResult = await handle.promise;
				if (execResult.sessionId) {
					session = {
						id: execResult.sessionId,
						...(execResult.sessionFile !== undefined ? { file: execResult.sessionFile } : {}),
					};
				}

				if (signal.aborted || execResult.status === "stopped") {
					return { errorClass: "stopped", message: execResult.error ?? String(signal.reason ?? "stopped"), session };
				}
				if (execResult.status === "failed") {
					const msg = execResult.error ?? "worker failed";
					return { errorClass: classifyHerderError(execResult.errorClass, msg), message: msg, session };
				}
				if (opts.schema !== undefined) {
					if (execResult.data === undefined) {
						return { errorClass: "invalid_output", message: "step produced no structured output matching schema", session };
					}
					const problems = validateSchema(opts.schema, execResult.data);
					if (problems.length > 0) {
						return {
							errorClass: "invalid_output",
							message: `structured output failed schema validation: ${problems.join("; ")}`,
							session,
						};
					}
				}

				hit("after-agent", key);

				let commit: string | null = null;
				let warning: string | undefined;
				if (write) {
					try {
						const replyRef = store.outputs.put(JSON.stringify({ text: execResult.output, data: execResult.data, usage: execResult.usage }));
						commit = await vcs.snapshot(path, stepCommitMessage(key, fingerprint, replyRef), base);
						if (commit) {
							hit("after-commit", key);
							await vcs.updateRef(ref, commit, null);
							hit("after-ref", key);
						}
					} catch (error) {
						if (error instanceof Crash) throw error;
						return await keepQuarantined(error, commit);
					}
				} else if (!(await vcs.isClean(path)) || (await vcs.worktreeHead(path)) !== base) {
					warning = READ_ONLY_WARNING;
					if (gates.length > 0) await resetOrRecreateWorktree(vcs, path, base);
				}

				const checks =
					gates.length > 0
						? await runGates(gates, path, commit ?? base, key, signal, (id) =>
								emitUpdate({
									stepId: key,
									label,
									role: role.name,
									task: opts.task,
									phase,
									status: "running",
									running: true,
									attempt: attemptNumber,
									workerId,
									sessionId: session?.id,
									stage: `gate ${id}`,
								}),
							)
						: undefined;

				const status: StepCompletedEvent["status"] = checks?.some((c) => !c.passed)
					? "gate_failed"
					: write && !commit
						? "no_changes"
						: "ok";

				const result = recordCompletion({
					key,
					fingerprint,
					status,
					text: execResult.output,
					reused: false,
					data: execResult.data,
					commit: commit ?? undefined,
					ref: commit ? ref : undefined,
					checks,
					usage: execResult.usage,
					warning,
					session,
				});
				hit("after-journal", key);

				emitUpdate({
					stepId: key,
					label,
					role: role.name,
					task: opts.task,
					phase,
					status: result.status,
					running: false,
					attempt: attemptNumber,
					workerId,
					sessionId: session?.id,
					summary: result.commit ? `commit ${shortSha12(result.commit)}` : result.status,
				});

				return result;
			} catch (error) {
				if (error instanceof Crash) throw error;
				return failureOf(error, session);
			} finally {
				await lease.release();
			}
		}

		hit("before-worktree", key);
		let retries = 0;
		let restarts = 0;
		for (let number = 1; ; number++) {
			if (signal.aborted) return makeStopped(number);
			if (number === 1 && store.state().liveAgentStarts >= cap) {
				throw new Error(`agent cap reached: this run has started ${cap} agents`);
			}
			if (number > 1 && ctx.launch !== undefined && usageLimited.has(ctx.launch)) {
				journalFailure(number, { errorClass: "usage_limit", message: USAGE_LIMITED }, true);
				return failedStepResult(key, "usage_limit", USAGE_LIMITED);
			}
			const outcome = await runAttempt(number);
			if (!("errorClass" in outcome)) return outcome;
			if (outcome.errorClass === "stopped") {
				journalFailure(number, outcome, true);
				return stoppedStepResult(key);
			}
			const backoff =
				outcome.errorClass === "transient" || outcome.errorClass === "rate_limit" ? limits.retryBackoffMs[retries] : undefined;
			const restart = outcome.errorClass === "stall" && restarts < limits.stallRestarts;
			const final = backoff === undefined && !restart;
			journalFailure(number, outcome, final);
			if (final) {
				if (outcome.errorClass === "usage_limit" && ctx.launch !== undefined) usageLimited.add(ctx.launch);
				return failedStepResult(key, outcome.errorClass, outcome.message);
			}
			if (backoff !== undefined) {
				retries++;
				try {
					await sleep(backoff, signal);
				} catch {
					return makeStopped(number + 1);
				}
			} else {
				restarts++;
			}
		}
	}

	async function execute(
		prompt: string,
		opts: AgentOptions,
		ctx: StepRunContext,
		identity: StepIdentity,
		key: string,
		occurrence: number,
	): Promise<StepResult> {
		const signal = combineSignals(deps.signal, ctx.signal) ?? new AbortController().signal;
		const ref = stepRef(runId, key);
		const found = await lookupStep(store.state(), vcs, ref, key, identity, opts.fresh === true);
		const stats = ctx.stats;
		const label = opts.label ?? key;
		const phase = opts.phase ?? ctx.phase?.();

		if (found.kind === "hit") {
			if (stats) stats.reused++;
			const res = fromCompletion(found.completion, true);
			emitUpdate({
				stepId: key,
				label,
				role: identity.role.name,
				task: opts.task,
				phase,
				status: res.status,
				running: false,
				sessionId: found.completion.sessionId,
				summary: "reused",
			});
			return res;
		}
		const reply = found.kind === "adopt" ? await readReply(found.commit) : undefined;
		if (found.kind === "adopt" && (reply || opts.schema === undefined)) {
			if (stats) stats.reused++;
			return adopt(key, identity, found.commit, reply, signal, opts, ctx);
		}
		if (stats) {
			if (found.changed) stats.changed++;
			else stats.new++;
		}
		if (ctx.launch !== undefined && usageLimited.has(ctx.launch)) return failedStepResult(key, "usage_limit", USAGE_LIMITED);
		if (signal.aborted) return stoppedStepResult(key);
		if (found.kind === "adopt" || found.staleRef) await vcs.deleteRefs(ref);

		let finalStatus: StepStatus | undefined;
		let finalSummary: string | undefined;
		try {
			const result = await runLive(prompt, opts, ctx, identity, key, occurrence, signal);
			finalStatus = result.status;
			finalSummary = result.error?.message ?? (result.commit ? `commit ${shortSha12(result.commit)}` : result.status);
			return result;
		} finally {
			finalStatus ??= signal.aborted ? "stopped" : "failed";
			emitUpdate({
				stepId: key,
				label,
				role: identity.role.name,
				task: opts.task,
				phase,
				status: finalStatus,
				running: false,
				...(finalSummary ? { summary: finalSummary } : {}),
			});
		}
	}

	return {
		async run(prompt, opts = {}, ctx = {}) {
			const base = opts.base !== undefined ? await vcs.resolve(opts.base) : (ctx.base?.() ?? (await requireIntegrationHead(vcs, runId)));
			const identity = resolveStepIdentity(prompt, opts, deps.roles, deps.checks, base);
			if (ctx.occurrences) {
				let ids = launchIds.get(ctx.occurrences);
				if (!ids) {
					ids = new Map();
					launchIds.set(ctx.occurrences, ids);
				}
				const seen = ids.get(identity.id);
				if (seen !== undefined && seen !== identity.fingerprint) {
					const which = identity.explicitId ? `step id ${JSON.stringify(identity.id)}` : `the implicit step id ${identity.id}`;
					throw new Error(
						`${which} is already used in this launch by a call with different inputs (base, gates, schema, or write mode); give each distinct step its own explicit id`,
					);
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
				.catch((error: unknown) => {
					throw error instanceof Crash ? error.error : error;
				})
				.finally(() => inflight.delete(key));
			inflight.set(key, { fingerprint: identity.fingerprint, promise });
			return promise;
		},
	};
}

// ---------------------------------------------------------------------------
// 2. Serial Atomic Integrator

export interface IntegrateDeps {
	runId: string;
	store: RunStore;
	vcs: Vcs;
	checks: readonly CheckSpec[];
	faults?: Faults;
	signal?: AbortSignal;
	onProgress?: () => void;
	proposeOnly?: ProposeOnlyPolicyStore;
}

/** A merge commit that passed its checks and is about to become the integration head. */
export interface IntegrationCandidate {
	commit: string;
	from: string;
	source: string;
	task?: string;
	checks: CheckResult[];
}

export interface IntegrateContext {
	from?: string;
	signal?: AbortSignal;
	onCheck?: (id: string) => void;
	/** Trusted host approval hook before advancing the integration ref. Rejecting keeps the head unchanged. */
	beforeAdvance?: (candidate: IntegrationCandidate, signal: AbortSignal) => Promise<void>;
}

export interface Integrator {
	integrate(source: StepResult | string, opts: IntegrateOptions, ctx?: IntegrateContext): Promise<IntegrateResult>;
	head(): Promise<string>;
}

const INTEGRATION_SLOT = "integration";
const integrationQueues = new Map<string, Promise<unknown>>();

function serializeIntegration<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const result = (integrationQueues.get(key) ?? Promise.resolve()).then(fn);
	const tail = result.catch(() => {});
	integrationQueues.set(key, tail);
	void tail.then(() => {
		if (integrationQueues.get(key) === tail) integrationQueues.delete(key);
	});
	return result;
}

function validateIntegrateOptions(opts: IntegrateOptions): void {
	if (opts === null || typeof opts !== "object") throw new Error("integrate: options must be an object with a message");
	const unknown = Object.keys(opts).filter((key) => !(INTEGRATE_OPTION_KEYS as readonly string[]).includes(key));
	if (unknown.length) throw new Error(`integrate: unknown option${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}`);
	if (typeof opts.message !== "string" || !opts.message.trim()) throw new Error("integrate: message must be a non-empty string");
	if (hasHerderTrailer(opts.message)) {
		throw new Error("integrate: message must not contain Herder-* trailers; integration commits are delivered as they are");
	}
	if (opts.task !== undefined && typeof opts.task !== "string") throw new Error("integrate: task must be a string");
	if (opts.checks !== undefined && (!Array.isArray(opts.checks) || opts.checks.some((id) => typeof id !== "string"))) {
		throw new Error("integrate: checks must be a list of check ids");
	}
}

const selectIntegrateChecks = (checks: readonly CheckSpec[], ids: readonly string[] | undefined) =>
	ids === undefined
		? checks.filter((c) => c.integrate)
		: resolveCheckSpecs(checks, ids, (id, known) => `integrate: unknown check ${JSON.stringify(id)}; known checks: ${known || "none"}`);

export function createIntegrator(deps: IntegrateDeps): Integrator {
	const { runId, store, vcs } = deps;
	const faults = deps.faults ?? noFaults;
	const ref = integrationRef(runId);
	const realHead = () => requireIntegrationHead(vcs, runId, `run ${runId} has no integration ref ${ref}`);
	const append = (event: JournalInput) => {
		store.journal.append(event);
		deps.onProgress?.();
	};

	async function integrateLocked(
		source: string,
		opts: IntegrateOptions,
		specs: CheckSpec[],
		logicalFrom: string,
		signal: AbortSignal | undefined,
		ctx: Pick<IntegrateContext, "onCheck" | "beforeAdvance">,
	): Promise<IntegrateResult> {
		const { onCheck, beforeAdvance } = ctx;
		const { message, task } = opts;
		const key = integrationKey(logicalFrom, source, message);
		const recorded = findIntegration(store.state(), key);
		if (recorded) return { status: "integrated", head: recorded.head, checks: recorded.checks };

		const current = await realHead();
		const parents = await vcs.parentsOf(current);
		if (parents.length === 1 && parents[0] === logicalFrom && (await vcs.message(current)).trimEnd() === message.trimEnd()) {
			const [expected, tree] = await Promise.all([vcs.mergeTree(logicalFrom, source), vcs.treeOf(current)]);
			if (expected.clean && expected.tree === tree) {
				append({ t: "integrate.completed", key, from: logicalFrom, source, head: current, tree, message, task, checks: [] });
				return { status: "integrated", head: current, checks: [] };
			}
		}

		signal?.throwIfAborted();
		const from = current;
		const merged = await vcs.mergeTree(from, source);
		if (!merged.clean) {
			append({ t: "integrate.failed", key, from, source, reason: "conflict", conflicts: merged.conflicts, message, task });
			return { status: "conflict", conflicts: merged.conflicts };
		}
		if (merged.tree === (await vcs.treeOf(from))) {
			append({ t: "integrate.completed", key, from, source, head: from, tree: merged.tree, message, task, checks: [] });
			return { status: "integrated", head: from, checks: [] };
		}
		const commit = await vcs.commitTree(merged.tree, [from], message);
		faults.hit("after-merge-commit", key);
		const checks = await runChecksInWorktree(specs, {
			runId,
			vcs,
			store,
			slot: INTEGRATION_SLOT,
			commit,
			purpose: "integrate",
			key,
			signal,
			onCheck,
			onProgress: deps.onProgress,
			progressOn: "each",
			proposeOnly: deps.proposeOnly,
		});
		if (checks.some((c) => !c.passed)) {
			append({ t: "integrate.failed", key, from, source, reason: "checks_failed", checks, message, task });
			return { status: "checks_failed", checks };
		}
		signal?.throwIfAborted();
		if (beforeAdvance) {
			await beforeAdvance({ commit, from, source, task, checks }, signal ?? new AbortController().signal);
			signal?.throwIfAborted();
		}
		faults.hit("before-ref-advance", key);
		await vcs.updateRef(ref, commit, from);
		faults.hit("after-ref-advance", key);
		append({ t: "integrate.completed", key, from, source, head: commit, tree: merged.tree, message, task, checks });
		return { status: "integrated", head: commit, checks };
	}

	return {
		head: realHead,
		async integrate(source, opts, ctx = {}) {
			validateIntegrateOptions(opts);
			const specs = selectIntegrateChecks(deps.checks, opts.checks);
			let commit: string;
			if (typeof source === "string") {
				commit = await vcs.resolve(source);
			} else if (source === null || typeof source !== "object") {
				throw new Error("integrate: source must be a step result or a commit");
			} else if (source.status === "failed" || source.status === "stopped") {
				throw new Error(`integrate: step ${source.key} ${source.status}; only completed steps can be integrated`);
			} else if (source.status === "gate_failed") {
				const recorded = source.commit ? findGateFailedCommit(store.state(), source.commit) : undefined;
				const failed = failedCheckIds(source.checks);
				throw gateFailedError(source.key, failed.length ? failed : recorded?.failedChecks, source.commit, true);
			} else if (source.commit !== undefined) {
				commit = await vcs.resolve(source.commit);
			} else if (source.status === "no_changes") {
				return { status: "integrated", head: ctx.from ?? (await realHead()) };
			} else {
				throw new Error(`integrate: step ${source.key} has no commit (read-only steps cannot be integrated)`);
			}
			const refused = findGateFailedCommit(store.state(), commit);
			if (refused) throw gateFailedError(refused.key, refused.failedChecks, refused.commit, true);
			const logicalFrom = ctx.from ?? (await realHead());
			return serializeIntegration(store.paths.dir, () =>
				integrateLocked(commit, opts, specs, logicalFrom, combineSignals(ctx.signal, deps.signal), ctx),
			);
		},
	};
}

// ---------------------------------------------------------------------------
// 3. Verification (`verifyRun`)

export interface VerifyDeps {
	runId: string;
	store: RunStore;
	vcs: Vcs;
	runtime: WorkerRuntime;
	ownerSessionId: string;
	ownerSessionFile?: string;
	repo?: string;
	roles: ReadonlyMap<string, RoleDefinition>;
	checks: readonly CheckSpec[];
	modelRuntime?: ModelRuntime;
	settingsManager?: SettingsManager;
	agentDir?: string;
	parentCtx?: ExtensionContext;
	limits?: Limits;
	signal?: AbortSignal;
	onProgress?: () => void;
	onStage?: (stage: string) => void;
	proposeOnly?: ProposeOnlyPolicyStore;
}

export interface VerifyOutcome {
	verdict: Verdict;
	head: string;
	checks: CheckResult[];
	criteria: CriterionResult[];
	gaps: Gap[];
	verifierRan: boolean;
	convergence?: number;
	reason?: string;
}

interface BlockedClaim {
	id: string;
	quote: string;
	reason: string;
}

interface VerifierReport {
	criteria: CriterionResult[];
	gaps: Gap[];
	blocked: BlockedClaim[];
}

type VerifierOutcome = VerifierReport | { error: string } | undefined;

const VERIFY_SLOT = "verify";
const STATUSES: CriterionStatus[] = ["met", "not_met", "cant_tell"];
const GAP_KINDS: Gap["kind"][] = ["missing", "partial", "contradicts", "unrequested"];
const STRING_SCHEMA = { type: "string" } as const;

export const VERIFIER_SCHEMA = {
	type: "object",
	required: ["criteria", "gaps", "blocked"],
	properties: {
		criteria: {
			type: "array",
			items: {
				type: "object",
				required: ["id", "status", "evidence"],
				properties: { id: STRING_SCHEMA, status: { type: "string", enum: STATUSES }, evidence: STRING_SCHEMA },
			},
		},
		gaps: {
			type: "array",
			items: {
				type: "object",
				required: ["kind", "criteria", "text"],
				properties: {
					kind: { type: "string", enum: GAP_KINDS },
					criteria: { type: "array", items: STRING_SCHEMA },
					text: STRING_SCHEMA,
				},
			},
		},
		blocked: {
			type: "array",
			items: {
				type: "object",
				required: ["id", "quote", "reason"],
				properties: { id: STRING_SCHEMA, quote: STRING_SCHEMA, reason: STRING_SCHEMA },
			},
		},
	},
} as const;

export function verifierNeeded(input: {
	integrations: readonly { task?: string }[];
	changedLines: number;
	criteria: readonly Criterion[];
}): boolean {
	const tasks = new Set(input.integrations.flatMap((e) => (e.task === undefined ? [] : [e.task])));
	const integrated = tasks.size + input.integrations.filter((e) => e.task === undefined).length;
	return integrated > 1 || input.changedLines > VERIFIER_DIFF_LINES || input.criteria.some((c) => c.verify.kind === "judge");
}

const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
const describeCheckLine = (c: CheckResult) =>
	c.passed ? `check ${c.id} passed` : `check ${c.id} ${c.timedOut ? "timed out" : `failed (exit ${c.exitCode ?? "none"})`}`;

export function computeVerdict(input: { criteria: readonly Criterion[]; checks: readonly CheckResult[]; verifier: VerifierOutcome }): {
	verdict: Verdict;
	criteria: CriterionResult[];
	gaps: Gap[];
	reason?: string;
} {
	const { checks, verifier } = input;
	const report = verifier && !("error" in verifier) ? verifier : undefined;
	const failed = verifier && "error" in verifier ? verifier.error : undefined;
	const judged = new Map<string, CriterionResult>();
	for (const r of report?.criteria ?? []) if (!judged.has(r.id)) judged.set(r.id, r);

	const criteria = input.criteria.map((c): CriterionResult => {
		const judgment = judged.get(c.id);
		if (c.verify.kind === "check") {
			const own = c.verify.checks.map((id) => checks.find((check) => check.id === id));
			const evidence = c.verify.checks.map((id, i) => (own[i] ? describeCheckLine(own[i]!) : `check ${id} did not run`)).join("; ");
			if (own.some((check) => !check?.passed)) return { id: c.id, status: "not_met", evidence };
			if (!report) return { id: c.id, status: "met", evidence };
			return judgment
				? { id: c.id, status: judgment.status, evidence: `${evidence}; verifier: ${judgment.evidence}` }
				: { id: c.id, status: "cant_tell", evidence: `${evidence}; the verifier did not assess it` };
		}
		return judgment
			? { id: c.id, status: judgment.status, evidence: judgment.evidence }
			: { id: c.id, status: "cant_tell", evidence: failed ? `verifier failed: ${failed}` : "the verifier did not assess it" };
	});

	const failedChecks = checks.filter((c) => !c.passed);
	const unmet = criteria.filter((r) => r.status !== "met");
	const blocked = (report?.blocked ?? []).filter((claim) => {
		const criterion = input.criteria.find((e) => e.id === claim.id);
		const quote = claim.quote.trim();
		return (
			!!criterion &&
			!!quote &&
			criterion.text.includes(quote) &&
			wordCount(quote) >= Math.min(3, wordCount(criterion.text)) &&
			unmet.some((r) => r.id === claim.id)
		);
	});

	const gaps: Gap[] = [
		...(report?.gaps ?? []),
		...(failed
			? [
					{
						kind: "missing" as const,
						criteria: input.criteria.map((c) => c.id),
						text: `verifier failed, so the run could not be verified: ${failed}`,
					},
				]
			: []),
		...blocked.map(
			(claim): Gap => ({
				kind: "contradicts",
				criteria: [claim.id],
				text: `cannot be satisfied as written ("${claim.quote.trim()}"): ${claim.reason}`,
			}),
		),
		...unmet.map(
			(r): Gap => ({
				kind: r.status === "cant_tell" ? "partial" : "missing",
				criteria: [r.id],
				text: `${r.status}: ${r.evidence}`,
			}),
		),
		...failedChecks.map(
			(c): Gap => ({
				kind: "missing",
				criteria: input.criteria.filter((e) => e.verify.kind === "check" && e.verify.checks.includes(c.id)).map((e) => e.id),
				text: `${describeCheckLine(c)} at ${shortSha12(c.commit)}`,
			}),
		),
	];

	if (failed) return { verdict: "not_met", criteria, gaps, reason: `verifier failed: ${failed}` };
	if (!failedChecks.length && !unmet.length) return { verdict: "met", criteria, gaps };
	if (!failedChecks.length && unmet.every((r) => blocked.some((c) => c.id === r.id))) {
		return {
			verdict: "blocked",
			criteria,
			gaps,
			reason: blocked.map((c) => `${c.id} cannot be satisfied as written: ${c.reason}`).join("; "),
		};
	}
	const reasons = [
		...(failedChecks.length ? [`failed checks: ${failedChecks.map((c) => c.id).join(", ")}`] : []),
		...(unmet.length ? [`criteria not met: ${unmet.map((r) => `${r.id} (${r.status})`).join(", ")}`] : []),
	];
	return { verdict: "not_met", criteria, gaps, reason: reasons.join("; ") };
}

function parseVerifierReport(data: unknown): VerifierReport {
	if (data === undefined) throw new Error("the verifier returned no structured result");
	const problems = validateSchema(VERIFIER_SCHEMA, data);
	if (problems.length) throw new Error(`invalid verifier result: ${problems.join("; ")}`);
	const report = data as VerifierReport;
	return {
		criteria: report.criteria.map(({ id, status, evidence }) => ({ id, status, evidence })),
		gaps: report.gaps.map(({ kind, criteria, text }) => ({ kind, criteria: [...criteria], text })),
		blocked: report.blocked.map(({ id, quote, reason }) => ({ id, quote, reason })),
	};
}

function fencedBlock(text: string): string {
	const fence = "`".repeat(Math.max(3, Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1));
	return `${fence}\n${text.replace(/\n$/, "")}\n${fence}`;
}

function buildVerifierPrompt(input: {
	goal: string;
	criteria: readonly Criterion[];
	checks: readonly CheckResult[];
	specs: readonly CheckSpec[];
	base: string;
	head: string;
	diffStat: string;
	plan: string;
}): string {
	const checks = input.checks.map(
		(c) =>
			`### ${c.id}: ${c.passed ? "passed" : "FAILED"}\nCommand: \`${input.specs.find((s) => s.id === c.id)?.command ?? ""}\`\nExit code: ${c.exitCode ?? "none"}${c.timedOut ? " (timed out)" : ""}\nOutput tail:\n${fencedBlock(c.tail || "(no output)")}`,
	);
	return [
		`Verify the change from ${input.base} (base) to ${input.head} (head) against its goal. Your working directory is checked out at the head.`,
		"## Rules",
		"- Plan checkboxes, task lists, commit messages, and agent summaries are claims, not evidence.",
		"- For every acceptance criterion return `met`, `not_met`, or `cant_tell`, citing the evidence (check results, `file:line` you read, output of read-only commands you ran). A criterion verified by a check is met only if that check passed. When in doubt, never answer `met`.",
		"- Report gaps: `missing`, `partial`, `contradicts` (violates a criterion or a constraint), and `unrequested` (changes outside the goal or out of scope), each with the criterion IDs it concerns. Report every constraint violation and unrequested change.",
		"- List a criterion under `blocked` only when it cannot be satisfied as written; `quote` must be at least three words copied verbatim from that criterion's text (the whole text if it is shorter).",
		`- Criteria to assess: ${input.criteria.map((c) => c.id).join(", ")}.`,
		"## Goal (goal.md)",
		fencedBlock(input.goal),
		`## Check results at ${input.head}`,
		...(checks.length ? checks : ["No checks are declared."]),
		`## Diff summary (git diff --stat ${input.base}..${input.head})`,
		fencedBlock(input.diffStat || "(no changes)"),
		`List the changed files with \`git diff --name-only ${input.base} ${input.head}\` and read them in your working directory.`,
		"## Plan (plan.md; claims, not evidence)",
		fencedBlock(input.plan || "(empty)"),
	].join("\n\n");
}

export async function verifyRun(deps: VerifyDeps): Promise<VerifyOutcome> {
	const { store, vcs, runId } = deps;
	const state = store.state();
	if (!state.goal) throw new Error("cannot verify: the goal is not approved");
	const goalText = readFileSync(store.paths.goal, "utf8");
	if (hashGoal(goalText) !== state.goal.sha256) {
		throw new Error("cannot verify: goal.md changed after approval; restore the approved goal or approve the new one");
	}
	const goal = parseGoal(goalText);
	const base = state.base;
	const head = (await vcs.readRef(integrationRef(runId))) ?? state.integrationHead;
	if (!base || !head) throw new Error("cannot verify: the run has no base commit");
	const limits = deps.limits ?? LIMITS;
	const signal = deps.signal ?? new AbortController().signal;
	const repo = resolveRepoLabel(vcs, deps.repo);

	const checks = await runChecksInWorktree(deps.checks, {
		runId,
		vcs,
		store,
		slot: VERIFY_SLOT,
		commit: head,
		purpose: "verify",
		signal,
		cleanWhenEmpty: true,
		onCheck: (id) => deps.onStage?.(`check ${id}`),
		proposeOnly: deps.proposeOnly ?? deps.runtime.host?.proposeOnly,
	});

	let verifier: VerifierOutcome;
	let verifierRan = false;
	const range = `${base}..${head}`;
	if (verifierNeeded({ integrations: state.integrations, changedLines: await vcs.changedLines(range), criteria: goal.criteria })) {
		deps.onStage?.("verifier");
		verifierRan = true;
		const role = resolveRole(deps.roles, "verifier");
		const plan = existsSync(store.paths.plan) ? readFileSync(store.paths.plan, "utf8") : "";
		const prompt = buildVerifierPrompt({
			goal: goalText,
			criteria: goal.criteria,
			checks,
			specs: deps.checks,
			base,
			head,
			diffStat: await vcs.diffStat(range),
			plan,
		});
		try {
			if (!role) throw new Error("the verifier role is not defined");
			const lease = await acquireReadOnlyWorktree(vcs, runId, head);
			try {
				const handle = deps.runtime.spawn({
					ownerSessionId: deps.ownerSessionId,
					ownerSessionFile: deps.ownerSessionFile,
					kind: "herder",
					role: role.name,
					prompt,
					description: `verify ${runId}`,
					cwd: lease.path,
					agentDir: deps.agentDir,
					sessionDir: store.paths.sessions,
					background: false,
					isolation: "inherit",
					runId,
					stepId: "verifier",
					structuredSchema: VERIFIER_SCHEMA,
					retainSession: false,
					notifyParent: false,
					timeoutMs: limits.timeoutMs,
					stallMs: limits.stallMs,
					signal,
					sessionLink: {
						kind: "herder-step",
						parentSessionId: deps.ownerSessionId,
						...(deps.ownerSessionFile !== undefined ? { parentSessionFile: deps.ownerSessionFile } : {}),
						agentType: role.name,
						description: `verify ${runId}`,
						herder: {
							runId,
							stepKey: "verifier-0",
							stepId: "verifier",
							role: role.name,
							attempt: 1,
							repo,
						},
					},
					parentCtx: deps.parentCtx,
					modelRuntime: deps.modelRuntime,
					settingsManager: deps.settingsManager,
				});
				const res = await handle.promise;
				if (signal.aborted || res.status === "stopped") {
					throw signal.reason ?? new Error("verification aborted");
				}
				if (res.status === "failed") {
					throw new Error(res.error ?? "verifier worker failed");
				}
				verifier = parseVerifierReport(res.data);
			} finally {
				await lease.release();
			}
		} catch (error) {
			if (signal.aborted) throw error;
			verifier = { error: errorMessage(error) };
		}
	}

	const { verdict, criteria, gaps, reason } = computeVerdict({ criteria: goal.criteria, checks, verifier });
	const currentPlan = existsSync(store.paths.plan) ? readFileSync(store.paths.plan, "utf8") : "";
	const appended = appendConvergence(currentPlan, gaps);
	writeAtomic(store.paths.plan, appended.text);
	store.journal.append({ t: "verify.completed", head, checks, verdict, criteria, verifierRan, gaps });
	deps.onProgress?.();
	return { verdict, head, checks, criteria, gaps, verifierRan, convergence: appended.n, ...(reason ? { reason } : {}) };
}

// ---------------------------------------------------------------------------
// 4. Topological DAG Scheduler (`runHerderDag`)

export interface HerderDagStep {
	id: string;
	prompt: string;
	role?: string;
	label?: string;
	phase?: string;
	task?: string;
	write?: boolean;
	base?: string;
	dependsOn?: string[];
	gate?: string | string[];
	schema?: object;
	fresh?: boolean;
	timeoutMs?: number;
	stallMs?: number;
	effort?: string;
	integrate?: boolean;
	message?: string;
	integrateChecks?: string[];
	resolveConflict?: boolean;
	maxFixAttempts?: number;
}

export interface HerderDagStepOutcome {
	id: string;
	status: StepStatus | "skipped";
	step?: StepResult;
	integration?: IntegrateResult;
	resolvedBy?: StepResult;
	error?: string;
}

export interface HerderDagOutcome {
	launch: number;
	status: "completed" | "failed" | "stopped";
	head: string;
	reused: number;
	changed: number;
	new: number;
	steps: Record<string, HerderDagStepOutcome>;
	order: string[];
	verification?: VerifyOutcome;
	resultRef?: string;
	error?: string;
}

export interface HerderDagRequest {
	steps: readonly HerderDagStep[];
	verify?: boolean;
	integrate?: boolean;
	resolveConflicts?: boolean;
	concurrency?: number;
	resume?: number;
	args?: unknown;
}

export interface HerderDagDeps extends HerderStepExecutorDeps {
	integrator?: Integrator;
	onStage?: (stage: string) => void;
	onLaunchStarted?: (launch: number) => void;
	beforeIntegrateAdvance?: (candidate: IntegrationCandidate, signal: AbortSignal, launch: number) => Promise<void>;
}

/** Validates step IDs, missing dependencies, and cycles (Kahn topological check). Returns topological order. */
export function validateDag(steps: readonly HerderDagStep[]): string[] {
	const byId = new Map<string, HerderDagStep>();
	for (const step of steps) {
		if (!step || typeof step.id !== "string" || !step.id.trim()) {
			throw new Error("Every DAG step must have a non-empty string id.");
		}
		if (byId.has(step.id)) {
			throw new Error(`Duplicate DAG step id "${step.id}".`);
		}
		if (typeof step.prompt !== "string" || !step.prompt.trim()) {
			throw new Error(`DAG step "${step.id}" must have a non-empty prompt.`);
		}
		byId.set(step.id, step);
	}

	const indegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	for (const step of steps) {
		indegree.set(step.id, 0);
		dependents.set(step.id, []);
	}
	for (const step of steps) {
		const seenDeps = new Set<string>();
		for (const dep of step.dependsOn ?? []) {
			if (dep === step.id) throw new Error(`DAG cycle detected: step "${step.id}" depends on itself.`);
			if (!byId.has(dep)) throw new Error(`DAG step "${step.id}" depends on unknown step "${dep}".`);
			if (seenDeps.has(dep)) continue;
			seenDeps.add(dep);
			indegree.set(step.id, (indegree.get(step.id) ?? 0) + 1);
			dependents.get(dep)!.push(step.id);
		}
	}

	const ready: string[] = [];
	for (const step of steps) {
		if ((indegree.get(step.id) ?? 0) === 0) ready.push(step.id);
	}
	const order: string[] = [];
	while (ready.length > 0) {
		const id = ready.shift()!;
		order.push(id);
		for (const next of dependents.get(id) ?? []) {
			const remaining = (indegree.get(next) ?? 0) - 1;
			indegree.set(next, remaining);
			if (remaining === 0) ready.push(next);
		}
	}

	if (order.length !== steps.length) {
		const stuck = steps.filter((s) => !order.includes(s.id)).map((s) => s.id);
		throw new Error(`DAG contains a dependency cycle involving: ${stuck.join(", ")}.`);
	}
	return order;
}

const normalizeGateOutput = (checks: readonly CheckResult[] | undefined): string =>
	(checks ?? [])
		.filter((c) => !c.passed)
		.map(
			(c) =>
				`${c.id}:${c.exitCode}:${c.timedOut}:${c.tail.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "<t>").replace(/\b[0-9a-f]{7,40}\b/gi, "<sha>")}`,
		)
		.join("\n");

function buildFixPrompt(step: HerderDagStep, checks: readonly CheckResult[], attempt: number): string {
	const failed = checks
		.filter((c) => !c.passed)
		.map(
			(c) =>
				`### Gate ${c.id} (exit ${c.exitCode ?? "none"}${c.timedOut ? ", timed out" : ""})\n\`\`\`\n${c.tail || "(no output)"}\n\`\`\``,
		)
		.join("\n\n");
	return [
		`Fix attempt ${attempt} for step ${step.id}${step.task ? ` (${step.task})` : ""}.`,
		"The previous attempt failed its gate checks. Your worktree is checked out at the previous attempt's commit.",
		"Fix the root cause so all gates pass without weakening tests or checks.",
		`## Original task\n${step.prompt}`,
		`## Failing gate output\n${failed}`,
	].join("\n\n");
}

function buildResolverPrompt(step: HerderDagStep, stepBase: string, stepCommit: string, conflicts: readonly string[]): string {
	return [
		`Resolve integration conflicts for step ${step.id}${step.task ? ` (${step.task})` : ""}.`,
		`Conflicting files: ${conflicts.join(", ")}`,
		`Your worktree is checked out at the current integration head. Apply this task's change with:`,
		`\`git diff --binary ${stepBase} ${stepCommit} | git apply --3way\``,
		"Resolve all conflict markers so BOTH the current integration head changes and this task's changes work cleanly together.",
		"If both sides genuinely cannot be reconciled without dropping required behavior, leave the worktree clean with no changes.",
		`## Original task\n${step.prompt}`,
	].join("\n\n");
}

function stepSucceededForDependents(outcome: HerderDagStepOutcome): boolean {
	if (outcome.status !== "ok" && outcome.status !== "no_changes") return false;
	if (outcome.integration && outcome.integration.status !== "integrated") return false;
	return true;
}

export async function runHerderDag(deps: HerderDagDeps, request: HerderDagRequest): Promise<HerderDagOutcome> {
	const { runId, store, vcs } = deps;
	const limits = deps.limits ?? LIMITS;
	const steps = request.steps;
	if (steps.length === 0 && !request.verify) {
		throw new Error("DAG launch requires at least one step (or verify: true).");
	}
	const topoOrder = validateDag(steps);

	// Validate roles, gates, integration checks, and write permissions up front before starting.
	for (const step of steps) {
		const roleName = step.role ?? DEFAULT_ROLE;
		const defined = resolveRole(deps.roles, roleName);
		if (!defined) {
			throw new Error(`DAG step "${step.id}" uses unknown role "${roleName}"; known roles: ${[...deps.roles.keys()].sort().join(", ")}.`);
		}
		if (step.write === true && !defined.write) {
			throw new Error(`DAG step "${step.id}": role "${defined.name}" is read-only and cannot run with write: true.`);
		}
		const gateIds = step.gate === undefined ? [] : typeof step.gate === "string" ? [step.gate] : step.gate;
		resolveCheckSpecs(
			deps.checks,
			gateIds,
			(id, known) => `DAG step "${step.id}" references unknown gate "${id}" (declared: ${known || "none"}).`,
		);
		if (step.integrateChecks !== undefined) {
			resolveCheckSpecs(
				deps.checks,
				step.integrateChecks,
				(id, known) => `DAG step "${step.id}" references unknown integrateCheck "${id}" (declared: ${known || "none"}).`,
			);
		}
		if (step.message && hasHerderTrailer(step.message)) {
			throw new Error(`DAG step "${step.id}": integration message must not contain Herder-* trailers.`);
		}
	}

	const state = store.state();
	let startHead: string;
	if (request.resume !== undefined) {
		const prev = state.launches.get(request.resume);
		if (!prev) throw new Error(`cannot resume launch ${request.resume}: run ${runId} has no such launch`);
		startHead = prev.launched.head;
	} else {
		startHead = await requireIntegrationHead(vcs, runId);
	}

	await healRunWorktrees(vcs, runId);
	const { launch } = store.writeLaunchSpec({
		steps: steps.map(({ id, role, task, dependsOn, gate, integrate, message }) => ({
			id,
			role: role ?? DEFAULT_ROLE,
			task,
			dependsOn,
			gate,
			integrate,
			message,
		})),
		verify: request.verify === true,
		resume: request.resume,
	});

	if (existsSync(store.paths.plan)) {
		const planSha = sha256Hex(readFileSync(store.paths.plan));
		if (planSha !== state.planSha256) store.journal.append({ t: "plan.updated", sha256: planSha });
	}

	store.journal.append({
		t: "script.launched",
		launch,
		scriptSha256: sha256Hex(stableJson(request)),
		args: request.args ?? null,
		head: startHead,
		...(request.resume !== undefined ? { resumes: request.resume } : {}),
	});
	deps.onLaunchStarted?.(launch);

	const signal = deps.signal ?? new AbortController().signal;
	const stats: LaunchStats = { reused: 0, changed: 0, new: 0 };
	const occurrences = new Occurrences();
	const executor = createHerderStepExecutor({ ...deps, signal });
	const integrator =
		deps.integrator ??
		createIntegrator({
			runId,
			store,
			vcs,
			checks: deps.checks,
			faults: deps.faults,
			signal,
			onProgress: deps.onProgress,
			proposeOnly: deps.proposeOnly ?? deps.runtime.host?.proposeOnly,
		});

	const stepById = new Map(steps.map((s) => [s.id, s]));
	const pending = new Set<string>(steps.map((s) => s.id));
	const settled = new Map<string, HerderDagStepOutcome>();
	const running = new Map<string, Promise<void>>();
	const maxConcurrency = Math.max(1, Math.min(request.concurrency ?? limits.concurrentAgents, limits.concurrentAgents));
	const maxWriters = Math.max(1, limits.concurrentWriters);
	let activeTotal = 0;
	let activeWriters = 0;
	let logicalHead = startHead;
	let fatalError: string | undefined;

	const isWriterStep = (step: HerderDagStep): boolean => {
		const role = resolveRole(deps.roles, step.role ?? DEFAULT_ROLE);
		return step.write ?? role?.write ?? true;
	};

	const resolveBaseForStep = async (step: HerderDagStep): Promise<string> => {
		if (step.base !== undefined) return vcs.resolve(step.base);
		const depIds = step.dependsOn ?? [];
		if (depIds.length > 0) {
			const unintegratedCommits = depIds
				.map((id) => settled.get(id))
				.filter((o): o is HerderDagStepOutcome => o !== undefined && !o.integration && typeof o.step?.commit === "string")
				.map((o) => o.step!.commit!);
			if (unintegratedCommits.length === 1 && depIds.every((id) => !settled.get(id)?.integration)) {
				return unintegratedCommits[0]!;
			}
		}
		return logicalHead;
	};

	const runOneStep = async (step: HerderDagStep): Promise<void> => {
		const writer = isWriterStep(step);
		try {
			const stepBase = await resolveBaseForStep(step);
			const opts: AgentOptions = {
				id: step.id,
				...(step.label !== undefined ? { label: step.label } : {}),
				...(step.phase !== undefined ? { phase: step.phase } : {}),
				...(step.task !== undefined ? { task: step.task } : {}),
				...(step.role !== undefined ? { role: step.role } : {}),
				...(step.write !== undefined ? { write: step.write } : {}),
				base: stepBase,
				...(step.schema !== undefined ? { schema: step.schema } : {}),
				...(step.gate !== undefined ? { gate: step.gate } : {}),
				...(step.fresh !== undefined ? { fresh: step.fresh } : {}),
				...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
				...(step.stallMs !== undefined ? { stallMs: step.stallMs } : {}),
				...(step.effort !== undefined ? { effort: step.effort } : {}),
			};

			let result = await executor.run(step.prompt, opts, {
				launch,
				occurrences,
				base: () => stepBase,
				stats,
				signal,
			});

			// Optional capped fix loop when a writing step fails its gate checks.
			// Keep the last real commit as the base of subsequent fix steps even if a fix attempt changes nothing.
			const maxFix = Math.max(0, step.maxFixAttempts ?? 0);
			let lastCommit: string | undefined = result.commit;
			if (result.status === "gate_failed" && maxFix > 0 && !signal.aborted) {
				let lastSignature = normalizeGateOutput(result.checks);
				for (let fixAttempt = 1; fixAttempt <= maxFix; fixAttempt++) {
					if (signal.aborted) break;
					const fixBase = lastCommit ?? stepBase;
					const fixResult = await executor.run(
						buildFixPrompt(step, result.checks ?? [], fixAttempt),
						{
							...opts,
							id: `fix-${step.id}-${fixAttempt}`,
							label: `${step.label ?? step.id} (fix ${fixAttempt})`,
							base: fixBase,
						},
						{ launch, occurrences, base: () => fixBase, stats, signal },
					);
					if (fixResult.status === "no_changes") break;
					result = fixResult;
					if (fixResult.commit) lastCommit = fixResult.commit;
					if (fixResult.status !== "gate_failed") break;
					const nextSig = normalizeGateOutput(fixResult.checks);
					if (nextSig && nextSig === lastSignature) break;
					lastSignature = nextSig;
				}
			}

			const shouldIntegrate = writer && (step.integrate ?? request.integrate ?? true);
			let integration: IntegrateResult | undefined;
			let resolvedBy: StepResult | undefined;

			if (shouldIntegrate && result.status === "ok" && result.commit && !signal.aborted) {
				const commitMessage = step.message?.trim() || `${step.task ? `${step.task}: ` : ""}${step.label ?? step.id}`;
				const intOpts: IntegrateOptions = {
					message: commitMessage,
					...(step.task !== undefined ? { task: step.task } : {}),
					...(step.integrateChecks !== undefined ? { checks: step.integrateChecks } : {}),
				};
				const beforeAdvance = deps.beforeIntegrateAdvance
					? (candidate: IntegrationCandidate, intSignal: AbortSignal) =>
							deps.beforeIntegrateAdvance!(candidate, intSignal, launch)
					: undefined;
				deps.onStage?.(`${step.task ? `${step.task} ` : ""}integrating`);
				integration = await integrator.integrate(result, intOpts, {
					from: logicalHead,
					signal,
					onCheck: (id) => deps.onStage?.(`${step.task ? `${step.task} ` : ""}integrating · check ${id}`),
					...(beforeAdvance ? { beforeAdvance } : {}),
				});

				if (
					integration.status === "conflict" &&
					(step.resolveConflict ?? request.resolveConflicts ?? false) &&
					!signal.aborted &&
					resolveRole(deps.roles, "resolver")
				) {
					const resolveBase = await integrator.head();
					deps.onStage?.(`${step.task ? `${step.task} ` : ""}resolving conflict`);
					resolvedBy = await executor.run(
						buildResolverPrompt(step, stepBase, result.commit, integration.conflicts ?? []),
						{
							id: `resolve-${step.id}`,
							label: `${step.label ?? step.id} (resolve)`,
							role: "resolver",
							write: true,
							base: resolveBase,
							...(step.task !== undefined ? { task: step.task } : {}),
							...(step.gate !== undefined ? { gate: step.gate } : {}),
							...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
							...(step.stallMs !== undefined ? { stallMs: step.stallMs } : {}),
						},
						{ launch, occurrences, base: () => resolveBase, stats, signal },
					);
					if (resolvedBy.status === "ok" && resolvedBy.commit && !signal.aborted) {
						integration = await integrator.integrate(resolvedBy, intOpts, {
							from: resolveBase,
							signal,
							onCheck: (id) => deps.onStage?.(`${step.task ? `${step.task} ` : ""}integrating · check ${id}`),
							...(beforeAdvance ? { beforeAdvance } : {}),
						});
					}
				}

				if (integration.status === "integrated" && integration.head) {
					logicalHead = integration.head;
				}
			}

			const stepError =
				result.error?.message ??
				(integration && integration.status !== "integrated"
					? integration.status === "conflict"
						? `integration conflict: ${(integration.conflicts ?? []).join(", ")}`
						: `integration checks failed: ${failedCheckIds(integration.checks).join(", ")}`
					: undefined);

			settled.set(step.id, {
				id: step.id,
				status: result.status,
				step: result,
				...(integration ? { integration } : {}),
				...(resolvedBy ? { resolvedBy } : {}),
				...(stepError ? { error: stepError } : {}),
			});
		} catch (error) {
			const msg = errorMessage(error);
			if (signal.aborted) {
				settled.set(step.id, { id: step.id, status: "stopped", error: msg });
			} else {
				fatalError ??= msg;
				settled.set(step.id, { id: step.id, status: "failed", error: msg });
			}
		} finally {
			activeTotal--;
			if (writer) activeWriters--;
			running.delete(step.id);
		}
	};

	const scheduleReady = () => {
		let progressMade = true;
		while (progressMade) {
			progressMade = false;
			if (signal.aborted) {
				for (const id of [...pending]) {
					pending.delete(id);
					settled.set(id, { id, status: "stopped", error: "launch stopped" });
				}
				return;
			}
			for (const id of [...pending]) {
				const step = stepById.get(id)!;
				const depIds = step.dependsOn ?? [];
				if (!depIds.every((dep) => settled.has(dep))) continue;

				const failedDep = depIds.find((dep) => !stepSucceededForDependents(settled.get(dep)!));
				if (failedDep !== undefined) {
					const depOutcome = settled.get(failedDep)!;
					pending.delete(id);
					settled.set(id, {
						id,
						status: "skipped",
						error: `skipped because dependency "${failedDep}" ended with status ${depOutcome.status}${depOutcome.integration && depOutcome.integration.status !== "integrated" ? ` (${depOutcome.integration.status})` : ""}`,
					});
					progressMade = true;
					continue;
				}

				if (activeTotal >= maxConcurrency) continue;
				const writer = isWriterStep(step);
				if (writer && activeWriters >= maxWriters) continue;

				pending.delete(id);
				activeTotal++;
				if (writer) activeWriters++;
				const p = runOneStep(step);
				running.set(id, p);
				progressMade = true;
			}
		}
	};

	try {
		while (pending.size > 0 || running.size > 0) {
			scheduleReady();
			if (running.size === 0) break;
			await Promise.race(running.values());
		}
	} finally {
		if (running.size > 0) {
			await Promise.allSettled(running.values());
		}
	}

	const allStepsSucceeded = !signal.aborted && !fatalError && [...settled.values()].every((outcome) => stepSucceededForDependents(outcome));

	let verification: VerifyOutcome | undefined;
	if (request.verify && allStepsSucceeded) {
		try {
			verification = await verifyRun({
				runId,
				store,
				vcs,
				runtime: deps.runtime,
				ownerSessionId: deps.ownerSessionId,
				ownerSessionFile: deps.ownerSessionFile,
				repo: deps.repo,
				roles: deps.roles,
				checks: deps.checks,
				modelRuntime: deps.modelRuntime,
				settingsManager: deps.settingsManager,
				agentDir: deps.agentDir,
				parentCtx: deps.parentCtx,
				limits,
				signal,
				onProgress: deps.onProgress,
				onStage: deps.onStage,
			});
		} catch (error) {
			if (!signal.aborted) fatalError = errorMessage(error);
		}
	}

	const anyStopped = signal.aborted || [...settled.values()].some((o) => o.status === "stopped");
	const launchStatus: "completed" | "failed" | "stopped" = anyStopped
		? "stopped"
		: !allStepsSucceeded || fatalError !== undefined
			? "failed"
			: "completed";

	const stepRecord = Object.fromEntries(topoOrder.map((id) => [id, settled.get(id)!]));
	const currentHead = (await vcs.readRef(integrationRef(runId))) ?? logicalHead;
	const firstStepErr = [...settled.values()].find((o) => o.error)?.error;
	const errorSummary = fatalError ?? (launchStatus === "failed" ? firstStepErr : undefined);

	const summaryPayload = {
		launch,
		status: launchStatus,
		head: currentHead,
		steps: Object.fromEntries(
			topoOrder.map((id) => {
				const o = settled.get(id)!;
				return [
					id,
					{
						status: o.status,
						commit: o.step?.commit,
						integration: o.integration?.status,
						error: o.error,
					},
				];
			}),
		),
		...(verification ? { verdict: verification.verdict } : {}),
	};
	const resultRef = store.outputs.put(JSON.stringify(summaryPayload, null, 2));

	store.journal.append({
		t: "script.settled",
		launch,
		status: launchStatus,
		reused: stats.reused,
		changed: stats.changed,
		new: stats.new,
		resultRef,
		...(errorSummary ? { error: errorSummary } : {}),
	});
	try {
		if (deps.onProgress) deps.onProgress();
		else await store.renderProgressAsync();
	} catch {}

	return {
		launch,
		status: launchStatus,
		head: currentHead,
		reused: stats.reused,
		changed: stats.changed,
		new: stats.new,
		steps: stepRecord,
		order: topoOrder,
		...(verification ? { verification } : {}),
		resultRef,
		...(errorSummary ? { error: errorSummary } : {}),
	};
}

// ---------------------------------------------------------------------------
// 5. Atomic Delivery, Curation & Cleanup (`deliver`, `acceptCuration`, `cleanupRun`)

export interface DeliverDeps {
	runId: string;
	store: RunStore;
	vcs: Vcs;
	runtime: WorkerRuntime;
	ownerSessionId: string;
	ownerSessionFile?: string;
	repo?: string;
	roles: ReadonlyMap<string, RoleDefinition>;
	checks: readonly CheckSpec[];
	title: string;
	modelRuntime?: ModelRuntime;
	settingsManager?: SettingsManager;
	agentDir?: string;
	parentCtx?: ExtensionContext;
	signal?: AbortSignal;
	onProgress?: () => void;
	onStage?: (stage: string) => void;
	proposeOnly?: ProposeOnlyPolicyStore;
	confirm(summary: string): Promise<boolean>;
}

export interface DeliveryRequest {
	mode: DeliveryMode;
	curate?: boolean;
}

export interface DeliveryOutcome {
	status: "delivered" | "refused" | "cancelled";
	reason?: string;
	mode: DeliveryMode;
	target?: string;
	tip?: string;
	commits?: string[];
	rebasedOnto?: string;
	curated?: boolean;
	curation?: string;
	conflicts?: string[];
	checks?: CheckResult[];
	warning?: string;
}

const DELIVERY_MODES: readonly DeliveryMode[] = ["series", "branch", "squash", "uncommitted"];
const CURATE_SLOT = "curate";
const DELIVER_SLOT = "deliver";
const reviewBranch = (runId: string) => `herder/${runId}`;
const commitSubject = (message: string) => message.split("\n", 1)[0]!;

/** Accepts a curated series only with the same tip tree, linear history above base, and no Herder trailers. */
export async function acceptCuration(vcs: Vcs, base: string, head: string, tip: string): Promise<{ ok: boolean; reason?: string }> {
	if (tip === base) return { ok: false, reason: "the curator left HEAD at the base" };
	if ((await vcs.treeOf(tip)) !== (await vcs.treeOf(head))) {
		return { ok: false, reason: "the curated tip's tree differs from the verified tree" };
	}
	for (let commit = tip; commit !== base; ) {
		const parents = await vcs.parentsOf(commit);
		if (parents.length !== 1) {
			return {
				ok: false,
				reason: parents.length
					? `commit ${commit} is a merge; history above the base must be linear`
					: "the curated series does not descend from the base",
			};
		}
		if (hasHerderTrailer(await vcs.message(commit))) return { ok: false, reason: `commit ${commit} carries a Herder trailer` };
		commit = parents[0]!;
	}
	return { ok: true };
}

export async function cleanupRun(vcs: Vcs, commonDir: string, runId: string): Promise<void> {
	const errors: unknown[] = [];
	for (const step of [() => vcs.deleteRefs(refPrefix(runId)), () => vcs.removeWorktree(runPaths(commonDir, runId).worktrees)]) {
		try {
			await step();
		} catch (error) {
			errors.push(error);
		}
	}
	clearRunWorktreeState(commonDir, runId);
	if (errors.length) throw errors[0];
}

interface ExpectedCheckout {
	head: string;
	branch: string | null;
}

async function checkoutGuard(vcs: Vcs, mode: DeliveryMode, expected?: ExpectedCheckout): Promise<string | undefined> {
	if (mode === "branch") return undefined;
	const branch = await vcs.currentBranch();
	if (mode !== "uncommitted" && branch === null) {
		return "the checkout is on a detached HEAD; check out the branch to deliver to";
	}
	if (!(await vcs.isClean())) return "the checkout has uncommitted or untracked changes; commit or stash them first";
	if (!expected) return undefined;
	if (mode !== "uncommitted" && branch !== expected.branch) {
		return `the checkout switched from ${expected.branch} to ${branch} after the delivery was prepared; deliver again`;
	}
	const head = await vcs.head();
	return head !== expected.head
		? `HEAD moved from ${shortSha12(expected.head)} to ${shortSha12(head)} after the delivery was prepared; deliver again`
		: undefined;
}

async function ignoredInTheWay(vcs: Vcs, mode: DeliveryMode, onto: string, tip: string): Promise<string | undefined> {
	if (mode !== "series" && mode !== "squash") return undefined;
	const paths = await vcs.ignoredCollisions(onto, tip);
	if (!paths.length) return undefined;
	const listed = paths.length > 10 ? `${paths.slice(0, 10).join(", ")}, and ${paths.length - 10} more` : paths.join(", ");
	return `the delivery would overwrite files the checkout ignores (${listed}); move or delete them, then deliver again`;
}

async function buildCuratorPrompt(vcs: Vcs, runId: string, base: string, head: string): Promise<string> {
	const commits = await vcs.revList(`${base}..${head}`);
	const series = await Promise.all(
		commits.map(async (commit) => {
			const [msg, parents] = await Promise.all([vcs.message(commit), vcs.parentsOf(commit)]);
			const stat = await vcs.diffStat(`${parents[0]}..${commit}`);
			return `### ${commit}\n${msg.trimEnd()}\n\n${stat}`;
		}),
	);
	return [
		`Curate the commit series of Herder run ${runId} into a clean, logical series.`,
		`Base: ${base}`,
		`Head (reproduce this tree exactly): ${head}`,
		`Your worktree is checked out on a detached HEAD at the base. Create the new series as ordinary commits on that detached HEAD and leave HEAD at the new tip. \`git diff ${head} HEAD\` must print nothing when you finish. No \`Herder-*\` trailers in any message.`,
		`Original series (oldest first):\n\n${series.join("\n\n")}`,
	].join("\n\n");
}

async function runCurator(deps: DeliverDeps, base: string, head: string, signal: AbortSignal): Promise<{ tip?: string; reason?: string }> {
	const { vcs, runId, store } = deps;
	const role = resolveRole(deps.roles, "curator");
	if (!role) return { reason: "no curator role is defined" };
	const repo = resolveRepoLabel(vcs, deps.repo);
	const path = worktreePath(vcs.commonDir(), runId, CURATE_SLOT);
	await vcs.removeWorktree(path);
	try {
		await vcs.addWorktree(path, base);
		const prompt = await buildCuratorPrompt(vcs, runId, base, head);
		const handle = deps.runtime.spawn({
			ownerSessionId: deps.ownerSessionId,
			ownerSessionFile: deps.ownerSessionFile,
			kind: "herder",
			role: role.name,
			prompt,
			description: `curate ${runId}`,
			cwd: path,
			agentDir: deps.agentDir,
			sessionDir: store.paths.sessions,
			background: false,
			isolation: "inherit",
			runId,
			stepId: "curator",
			retainSession: false,
			notifyParent: false,
			timeoutMs: LIMITS.timeoutMs,
			stallMs: LIMITS.stallMs,
			signal,
			sessionLink: {
				kind: "herder-step",
				parentSessionId: deps.ownerSessionId,
				...(deps.ownerSessionFile !== undefined ? { parentSessionFile: deps.ownerSessionFile } : {}),
				agentType: role.name,
				description: `curate ${runId}`,
				herder: {
					runId,
					stepKey: "curator-0",
					stepId: "curator",
					role: role.name,
					attempt: 1,
					repo,
				},
			},
			parentCtx: deps.parentCtx,
			modelRuntime: deps.modelRuntime,
			settingsManager: deps.settingsManager,
		});
		const res = await handle.promise;
		if (signal.aborted || res.status === "stopped") throw signal.reason ?? new Error("curation aborted");
		if (res.status === "failed") return { reason: `curation failed: ${res.error ?? "curator worker failed"}` };
		const tip = await vcs.worktreeHead(path);
		const verdict = await acceptCuration(vcs, base, head, tip);
		if (!verdict.ok) return { reason: `curation rejected: ${verdict.reason}` };
		await vcs.updateRef(curatedRef(runId), tip);
		return { tip };
	} catch (error) {
		if (signal.aborted) throw error;
		return { reason: `curation failed: ${errorMessage(error)}` };
	} finally {
		try {
			await vcs.removeWorktree(path);
		} catch {}
	}
}

async function finishDelivery(
	deps: DeliverDeps,
	event: JournalInput<DeliveryCompletedEvent>,
	journaled: boolean,
	extra: Partial<DeliveryOutcome> = {},
): Promise<DeliveryOutcome> {
	const { store, vcs, runId } = deps;
	if (!journaled) store.journal.append(event);
	let warning: string | undefined;
	try {
		await cleanupRun(vcs, vcs.commonDir(), runId);
	} catch (error) {
		warning = cleanupWarning(runId, error);
	}
	store.journal.append({ t: "run.finished", status: "delivered", reason: `delivered as ${event.mode} to ${event.target}` });
	deps.onProgress?.();
	const { mode, target, tip, commits, rebasedOnto, checks, curated } = event;
	return { ...extra, status: "delivered", mode, target, tip, commits, rebasedOnto, checks, curated, ...(warning ? { warning } : {}) };
}

function replayDeliverChecks(deps: DeliverDeps): CheckResult[] {
	let batch: CheckResult[] = [];
	let latest: CheckResult[] = [];
	for (const e of deps.store.journal.read()) {
		if (e.t === "delivery.started") latest = batch;
		if (e.t !== "check.completed" || e.purpose !== "deliver") continue;
		if (batch[0]?.commit !== e.commit) batch = [];
		const { checkId: id, commit, exitCode, timedOut, durationMs, tail, logRef } = e;
		batch.push({ id, commit, exitCode, timedOut, durationMs, tail, logRef, passed: exitCode === 0 && !timedOut });
	}
	return latest;
}

async function recoverInterruptedDelivery(
	deps: DeliverDeps,
	started: DeliveryStartedEvent,
): Promise<{ done?: JournalInput<DeliveryCompletedEvent>; refuse?: string }> {
	const { vcs } = deps;
	const { mode, target, tip, onto, commits, rebasedOnto, curated } = started;
	const done = (at = tip) => ({
		done: {
			t: "delivery.completed" as const,
			mode,
			target,
			tip: at,
			commits,
			rebasedOnto,
			...(rebasedOnto ? { checks: replayDeliverChecks(deps) } : {}),
			curated,
		},
	});
	const prefix = `a ${mode} delivery to ${target} was interrupted`;
	if (mode === "branch") {
		const at = await vcs.readRef(`refs/heads/${target}`);
		return at === tip
			? done()
			: at === null
				? {}
				: {
						refuse: `${prefix}, and branch ${target} now points at ${shortSha12(at)} instead of ${shortSha12(tip)}; delete or rename it to deliver again`,
					};
	}
	const head = await vcs.head();
	const reaches = async (from: string, to: string) => from === to || (await vcs.revList(`${from}..${to}`)).length === 0;
	const offLine = {
		refuse: `${prefix}, and HEAD is now ${shortSha12(head)}, which does not contain the HEAD it wrote onto (${shortSha12(onto)}); check whether the changes arrived, then reset to ${shortSha12(onto)} to deliver again or abort the run`,
	};
	if (mode === "series") return (await reaches(head, tip)) ? done() : (await reaches(head, onto)) ? {} : offLine;
	if (mode === "squash") {
		if (!(await reaches(head, onto))) return offLine;
		const tree = await vcs.treeOf(tip);
		let written: string | undefined;
		for (const c of await vcs.revList(`${onto}..${head}`)) {
			const p = await vcs.parentsOf(c);
			if (p.length === 1 && p[0] === onto && (await vcs.treeOf(c)) === tree) {
				written = c;
				break;
			}
		}
		if (written === undefined) return {};
		return written === tip
			? done()
			: {
					refuse: `${prefix}, and ${target} has ${shortSha12(written)} with the delivered tree instead of the delivered commit ${shortSha12(tip)}; check whether it is the delivery, then abort the run or reset to ${shortSha12(onto)} to deliver again`,
				};
	}
	if (head !== onto) {
		return (await vcs.isClean())
			? {}
			: {
					refuse: `${prefix}, HEAD moved from ${shortSha12(onto)} to ${shortSha12(head)}, and the checkout has uncommitted changes; check whether the changes arrived, then commit or clean them to deliver again or abort the run`,
				};
	}
	if (await vcs.isClean()) return {};
	const tree = await vcs.checkoutTree();
	if (tree === (await vcs.treeOf(tip))) return done();
	return tree === (await vcs.treeOf(onto))
		? {}
		: {
				refuse: `${prefix}, and the checkout has other changes than the delivered ones; inspect them, then clean the checkout to deliver again or abort the run`,
			};
}

export async function deliver(deps: DeliverDeps, request: DeliveryRequest): Promise<DeliveryOutcome> {
	const { runId, store, vcs } = deps;
	const { mode } = request;
	if (!DELIVERY_MODES.includes(mode)) {
		throw new Error(`unknown delivery mode ${JSON.stringify(mode)}; expected one of ${DELIVERY_MODES.join(", ")}`);
	}
	const signal = deps.signal ?? new AbortController().signal;
	const refuse = (reason: string, extra: Partial<DeliveryOutcome> = {}): DeliveryOutcome => ({
		...extra,
		status: "refused",
		reason,
		mode,
	});

	const state = store.state();
	if (state.finished) return refuse(`run ${runId} is already finished (${state.finished.status})`);
	if (state.delivery) return finishDelivery(deps, state.delivery, true);
	if (state.deliveryStarted) {
		const { done, refuse: refused } = await recoverInterruptedDelivery(deps, state.deliveryStarted);
		if (done) return finishDelivery(deps, done, false);
		if (refused) return refuse(refused);
	}
	const base = state.base;
	const head = await vcs.readRef(integrationRef(runId));
	if (base === undefined || head === null) return refuse(`run ${runId} has no base or integration head`);
	const verification = state.verification;
	if (!verification) return refuse("the run has not been verified; verify it before delivery");
	if (verification.verdict !== "met") return refuse(`the verification verdict is ${verification.verdict}; delivery requires met`);
	if (verification.head !== head) {
		return refuse(
			`verification ran at ${shortSha12(verification.head)}, but the integration head is now ${shortSha12(head)}; verify again`,
		);
	}
	if (head === base) return refuse("nothing to deliver: no changes were integrated");
	const blocked = await checkoutGuard(vcs, mode);
	if (blocked) return refuse(blocked);
	if (mode === "branch" && (await vcs.readRef(`refs/heads/${reviewBranch(runId)}`)) !== null) {
		return refuse(`branch ${reviewBranch(runId)} already exists`);
	}
	const title = deps.title.trim() || `Herder run ${runId}`;
	if (mode === "squash" && hasHerderTrailer(title)) return refuse("the goal title looks like a Herder trailer");

	let series = head;
	let curated = false;
	let curation: string | undefined;
	if (request.curate) {
		deps.onStage?.("curating");
		const result = await runCurator(deps, base, head, signal);
		deps.onStage?.("preparing");
		if (result.tip) {
			series = result.tip;
			curated = true;
		} else {
			curation = result.reason;
		}
	}
	const extra = (): Partial<DeliveryOutcome> => ({ curated, ...(curation ? { curation } : {}) });

	const onto = mode === "branch" ? base : await vcs.head();
	const expected: ExpectedCheckout = { head: onto, branch: await vcs.currentBranch() };
	let tip = series;
	let rebasedOnto: string | undefined;
	let checks: CheckResult[] | undefined;

	if (onto !== base) {
		let parent = onto;
		for (const commit of await vcs.revList(`${base}..${series}`)) {
			const parents = await vcs.parentsOf(commit);
			const merged = await vcs.mergeTree(parent, commit, parents[0]);
			if (!merged.clean) {
				return refuse(
					`replaying ${shortSha12(commit)} (${commitSubject(await vcs.message(commit))}) onto ${shortSha12(onto)} conflicts in ${merged.conflicts.join(", ")}; deliver with mode "branch" (a review branch on the run's base, no replay), or resolve the conflict on your branch and deliver again`,
					{ ...extra(), conflicts: merged.conflicts },
				);
			}
			if (merged.tree !== (await vcs.treeOf(parent))) {
				parent = await vcs.commitTree(merged.tree, [parent], await vcs.message(commit));
			}
		}
		tip = parent;
		rebasedOnto = onto;
		checks = await runChecksInWorktree(deps.checks, {
			runId,
			vcs,
			store,
			slot: DELIVER_SLOT,
			commit: tip,
			purpose: "deliver",
			signal,
			onCheck: (id) => deps.onStage?.(`check ${id}`),
			onProgress: deps.onProgress,
			proposeOnly: deps.proposeOnly ?? deps.runtime.host?.proposeOnly,
		});
		const failed = failedCheckIds(checks);
		if (failed.length) {
			return refuse(`checks failed at the replayed tip ${shortSha12(tip)}: ${failed.join(", ")}`, {
				...extra(),
				tip,
				rebasedOnto,
				checks,
			});
		}
	} else if ((await vcs.treeOf(tip)) !== (await vcs.treeOf(head))) {
		return refuse("the delivery tip's tree differs from the verified tree", extra());
	}

	const commits = await vcs.revList(`${onto}..${tip}`);
	const commitMessages = await Promise.all(commits.map((c) => vcs.message(c)));
	const markedIdx = commitMessages.findIndex((msg) => hasHerderTrailer(msg));
	if (markedIdx >= 0) {
		return refuse(`commit ${shortSha12(commits[markedIdx]!)} carries a Herder trailer; it cannot be delivered`, extra());
	}
	const ignored = await ignoredInTheWay(vcs, mode, onto, tip);
	if (ignored) return refuse(ignored, extra());

	const target = mode === "uncommitted" ? vcs.topLevel() : mode === "branch" ? reviewBranch(runId) : expected.branch!;
	const lines = [`Deliver Herder run ${runId} (${title}) as ${mode} to ${target}.`];
	if (rebasedOnto) {
		lines.push(
			`The checkout moved since the run started: replayed onto ${shortSha12(rebasedOnto)}; ${checks!.length ? `checks passed at the new tip (${checks!.map((c) => c.id).join(", ")})` : "no checks are defined"}.`,
		);
	}
	if (curated) lines.push("Using the curated series (same final tree as the verified head).");
	if (curation) lines.push(`Keeping the original series: ${curation}.`);
	if (mode === "branch") {
		lines.push(`Branch ${target} at ${shortSha12(tip)}, on the run's base ${shortSha12(base)}; the checkout is not touched.`);
	} else if (mode === "squash") {
		lines.push(`One commit "${title}" with the tree of ${shortSha12(tip)}, on top of ${shortSha12(onto)}.`);
	} else if (mode === "uncommitted") {
		lines.push(`The changes of ${commits.length} commit(s) are applied to the working tree, unstaged.`);
	}
	const stat = await vcs.diffStat(`${onto}..${tip}`);
	lines.push("Commits (oldest first):", ...commits.map((c, idx) => `  ${shortSha12(c)} ${commitSubject(commitMessages[idx]!)}`));
	if (stat) lines.push("Changes:", stat);
	if (!(await deps.confirm(lines.join("\n")))) {
		return { status: "cancelled", reason: "the user declined the delivery", mode, ...extra() };
	}

	const moved = (await checkoutGuard(vcs, mode, expected)) ?? (await ignoredInTheWay(vcs, mode, onto, tip));
	if (moved) return refuse(moved, extra());
	let delivered = mode === "uncommitted" ? [] : commits;
	if (mode === "squash") {
		const [tipTree, ontoTree] = await Promise.all([vcs.treeOf(tip), vcs.treeOf(onto)]);
		if (tipTree === ontoTree) {
			return finishDelivery(
				deps,
				{ t: "delivery.completed", mode, target, tip: onto, commits: [], rebasedOnto, checks, curated },
				false,
				extra(),
			);
		}
		tip = await vcs.commitTree(tipTree, [onto], title);
		delivered = [tip];
	}

	store.journal.append({ t: "delivery.started", mode, target, tip, onto, commits: delivered, rebasedOnto, curated });
	if (mode === "series" || mode === "squash") {
		try {
			await vcs.fastForward(tip);
		} catch (error) {
			const late = error instanceof GitError ? await ignoredInTheWay(vcs, mode, onto, tip) : undefined;
			if (late) return refuse(late, extra());
			throw error;
		}
	} else if (mode === "uncommitted") {
		await vcs.applyDiff(onto, tip);
	} else {
		try {
			await vcs.updateRef(`refs/heads/${target}`, tip, null);
		} catch (error) {
			if (error instanceof RefConflictError) return refuse(`branch ${target} already exists`, extra());
			throw error;
		}
	}
	return finishDelivery(
		deps,
		{ t: "delivery.completed", mode, target, tip, commits: delivered, rebasedOnto, checks, curated },
		false,
		extra(),
	);
}
