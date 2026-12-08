/**
 * runtime.ts — Host half of a workflow run: worker lifecycle, RPC bridge, semaphore, caps, and journal replay.
 */

import { cpus } from "node:os";
import { type ResourceLimits, Worker } from "node:worker_threads";
import { errorMessage } from "../internal-helpers.js";
import { MODEL_OVERRIDE_ERROR } from "../invocation-config.js";
import { type JournalKeyInput, journalKey, type WorkflowJournalEntry } from "./journal.js";
import { type CompiledSchema, compileJsonSchema } from "./json-schema.js";
import { extractMeta, type WorkflowMeta } from "./meta.js";
import type { WorkflowAgentEntry, WorkflowEntry } from "./progress.js";
import { WORKER_SOURCE } from "./worker-source.js";

export const MAX_SCRIPT_LENGTH = 524_288;
export const WORKFLOW_AGENT_CAP = 1000;
export const WORKFLOW_ITEM_CAP = 4096;
export const WORKFLOW_NESTED_CAP = 256;

export const WORKFLOW_RESOURCE_LIMITS: Readonly<ResourceLimits> = Object.freeze({
	maxOldGenerationSizeMb: 512,
	maxYoungGenerationSizeMb: 64,
	stackSizeMb: 4,
});

const PREVIEW_LENGTH = 200;

export class WorkflowRuntimeError extends Error {}

/** Concurrent agents allowed, leaving two cores for the host and UI (clamped to [1, 16]). */
export function workflowConcurrency(cpuCount: number = cpus().length): number {
	return Math.max(1, Math.min(16, cpuCount - 2));
}

export interface WorkflowSpawnRequest {
	agentId: string;
	index: number;
	prompt: string;
	label: string;
	agentType: string;
	/** @deprecated Legacy requests are rejected. Select agentType/config or inherit. */
	model?: string;
	effort?: string;
	isolation?: "worktree";
	onProgress?(info: Pick<WorkflowSpawnResult, "tokens" | "toolCalls">): void;
	onResolved?(info: {
		recordId?: string;
		modelName?: string;
		modelId?: string;
		thinking?: string;
		requestedThinking?: string;
		requestedModel?: string;
	}): void;
	schema?: CompiledSchema;
	phaseIndex?: number;
	phaseTitle?: string;
	gate?: string;
}

export interface WorkflowSpawnResult {
	ok: boolean;
	text?: string;
	error?: string;
	skipped?: boolean;
	tokens?: number;
	outputTokens?: number;
	structuredRetried?: boolean;
	toolCalls?: number;
	cwd?: string;
	gate?: WorkflowGateResult;
}

export interface WorkflowGateResult {
	ok: boolean;
	output: string;
}

export interface WorkflowScriptRef {
	name?: string;
	scriptPath?: string;
}

export type WorkflowScriptSource = { ok: true; script: string; path?: string } | { ok: false; message: string };

export interface WorkflowHost {
	supportsIsolation?: boolean;
	spawnAgent(request: WorkflowSpawnRequest): Promise<WorkflowSpawnResult>;
	abortAgent(agentId: string): void;
	resumeAgent?(
		agentId: string,
		prompt: string,
		onResolved?: WorkflowSpawnRequest["onResolved"],
		onProgress?: WorkflowSpawnRequest["onProgress"],
	): Promise<WorkflowSpawnResult>;
	runGate?(command: string, options: { agentId: string; cwd?: string }): Promise<WorkflowGateResult>;
	loadWorkflow?(ref: WorkflowScriptRef): Promise<WorkflowScriptSource> | WorkflowScriptSource;
}

export interface WorkflowControl {
	pause(): void;
	resume(): void;
	isPaused(): boolean;
	skip(index: number): boolean;
	retry(index: number): boolean;
}

export interface RunWorkflowOptions {
	script: string;
	args?: unknown;
	host: WorkflowHost;
	signal?: AbortSignal;
	onProgress?(entries: readonly WorkflowEntry[]): void;
	concurrency?: number;
	agentCap?: number;
	itemCap?: number;
	onControl?(control: WorkflowControl): void;
	nestedCap?: number;
	resourceLimits?: ResourceLimits;
	journal?: {
		entries?: readonly WorkflowJournalEntry[];
		append?(entry: WorkflowJournalEntry): void;
	};
}

export interface WorkflowRunResult {
	status: "completed" | "failed" | "killed";
	meta: WorkflowMeta;
	value?: unknown;
	error?: string;
	progress: WorkflowEntry[];
	agentCount: number;
	replayedCount: number;
}

function boundaryError(what: string, path: string): WorkflowRuntimeError {
	return new WorkflowRuntimeError(`Cannot pass ${what} across the workflow VM boundary (at ${path}).`);
}

function walk(value: unknown, path: string, seen: Set<object>): void {
	if (value === null) return;
	const kind = typeof value;
	if (kind === "string" || kind === "boolean") return;
	if (kind === "number") {
		if (!Number.isFinite(value)) throw boundaryError("a non-finite number", path);
		return;
	}
	if (kind === "undefined") {
		if (path === "args") return;
		throw boundaryError("undefined", path);
	}
	if (kind === "bigint") throw boundaryError("a BigInt", path);
	if (kind === "symbol") throw boundaryError("a symbol", path);
	if (kind === "function") throw boundaryError("a function", path);
	if (kind !== "object") throw boundaryError(`a ${kind}`, path);

	const object = value as object;
	if (seen.has(object)) throw boundaryError("a circular structure", path);
	seen.add(object);

	if (Object.getOwnPropertySymbols(object).length > 0) {
		throw boundaryError("an object with symbol keys", path);
	}

	if (Array.isArray(object)) {
		for (let i = 0; i < object.length; i++) {
			if (!Object.hasOwn(object, i)) throw boundaryError("a sparse array", `${path}[${i}]`);
			walk(object[i], `${path}[${i}]`, seen);
		}
		seen.delete(object);
		return;
	}

	const prototype = Object.getPrototypeOf(object);
	if (prototype !== null && prototype !== Object.prototype) {
		throw boundaryError("a non-plain object", path);
	}
	for (const [key, entry] of Object.entries(object)) walk(entry, `${path}.${key}`, seen);
	seen.delete(object);
}

/** Reject values that cannot survive JSON round-tripping across the worker boundary and resume journal. */
export function assertBoundarySafe(value: unknown, path: string): void {
	walk(value, path, new Set());
}

class Semaphore {
	private active = 0;
	private readonly waiters: (() => void)[] = [];

	constructor(private readonly limit: number) {}

	acquire(): Promise<void> {
		if (this.active < this.limit) {
			this.active++;
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			this.waiters.push(resolve);
		});
	}

	release(): void {
		const next = this.waiters.shift();
		if (next) next();
		else this.active--;
	}

	drain(): void {
		while (this.waiters.length > 0) this.waiters.shift()?.();
	}
}

interface AgentCallPayload {
	prompt: string;
	label?: string;
	agentType?: string;
	isolation?: "worktree";
	phaseIndex?: number;
	phaseTitle?: string;
	gate?: string;
	resume?: string;
	effort?: string;
	schema?: unknown;
}

type WorkerMessage =
	| { type: "call"; callId: number; method: string; payload: AgentCallPayload }
	| { type: "progress"; entries: WorkflowEntry[] }
	| { type: "complete"; resultJson?: string }
	| { type: "error"; message: string; stack?: string };

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

const preview = (text: string) => (text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH - 1)}…`);

function derivedLabel(prompt: string): string {
	const line = prompt.split("\n", 1)[0].trim();
	return line.length <= 60 ? line || "agent" : `${line.slice(0, 59)}…`;
}

interface CompletedChild {
	agentId: string;
	label: string;
	agentType: string;
	model?: string;
	isolation?: "worktree";
}

function applySchema(result: WorkflowSpawnResult, compiled: CompiledSchema): WorkflowSpawnResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(result.text ?? "");
	} catch {
		return { ...result, ok: false, error: "The agent did not return structured output: its answer was not JSON." };
	}
	const verdict = compiled.check(parsed);
	return verdict === true ? result : { ...result, ok: false, error: `The agent's answer did not match the requested schema: ${verdict}` };
}

async function applyGate(
	result: WorkflowSpawnResult,
	command: string,
	agentId: string,
	runGate: NonNullable<WorkflowHost["runGate"]>,
): Promise<WorkflowSpawnResult> {
	const outcome = result.gate ?? (await runGate(command, { agentId, ...(result.cwd !== undefined ? { cwd: result.cwd } : {}) }));
	const { gate: _ran, ...kept } = result;
	if (outcome.ok) return kept;
	const { text: _discarded, ...rest } = kept;
	const output = outcome.output.trim();
	return { ...rest, ok: false, error: output === "" ? `Gate command failed: ${command}` : output };
}

function unawaitedLaunchMessage(labels: readonly string[]): string {
	const list = labels.map((label) => `'${label}'`).join(", ");
	return `workflow script completed with unawaited agent launch(es): ${list}. Await or return each launch.`;
}

/** Validate script size, allowed characters, and `export const meta` block. */
export function validateScript(script: string): { meta: WorkflowMeta; body: string } {
	if (script.length > MAX_SCRIPT_LENGTH) {
		throw new WorkflowRuntimeError(`Workflow script is ${script.length} characters, over the limit of ${MAX_SCRIPT_LENGTH}.`);
	}
	if (CONTROL_CHARACTERS.test(script)) {
		throw new WorkflowRuntimeError("Workflow script contains control characters. Only tab, carriage return and newline are allowed.");
	}
	return extractMeta(script);
}

/** Run one workflow script in an isolated worker thread to completion. */
export async function runWorkflow(options: RunWorkflowOptions): Promise<WorkflowRunResult> {
	const { script, host } = options;
	assertBoundarySafe(options.args, "args");

	const { meta, body } = validateScript(script);
	const agentCap = options.agentCap ?? WORKFLOW_AGENT_CAP;
	const itemCap = options.itemCap ?? WORKFLOW_ITEM_CAP;
	const semaphore = new Semaphore(options.concurrency ?? workflowConcurrency());

	const progress: WorkflowEntry[] = [];
	const inflight = new Set<string>();
	const completedByLabel = new Map<string, CompletedChild>();
	const openLaunches = new Map<number, string>();
	let agentCount = 0;
	let aborted = false;
	let settled = false;

	const journalEntries = options.journal?.entries ?? [];
	const recordJournal = options.journal?.append;
	let prefixIntact = journalEntries.length > 0 && !journalEntries.some((entry) => entry.resumed);
	let replayedCount = 0;

	interface LiveAgent {
		agentId: string;
		started: boolean;
		intent?: "skip" | "retry";
		wake?: () => void;
	}
	const liveAgents = new Map<number, LiveAgent>();
	let spentOutputTokens = 0;

	let paused = false;
	const isPaused = () => paused;
	const pauseWaiters = new Set<() => void>();
	function releasePause(): void {
		for (const wake of [...pauseWaiters]) wake();
		pauseWaiters.clear();
	}
	function pauseGate(live: LiveAgent): Promise<void> {
		if (!paused || aborted || settled) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const wake = () => {
				pauseWaiters.delete(wake);
				live.wake = undefined;
				resolve();
			};
			live.wake = wake;
			pauseWaiters.add(wake);
		});
	}

	options.onControl?.({
		pause: () => {
			paused = true;
		},
		resume: () => {
			paused = false;
			releasePause();
		},
		isPaused: () => paused,
		skip: (index) => {
			const live = liveAgents.get(index);
			if (live === undefined || live.intent !== undefined) return false;
			live.intent = "skip";
			if (live.started) host.abortAgent(live.agentId);
			else live.wake?.();
			return true;
		},
		retry: (index) => {
			const live = liveAgents.get(index);
			if (live === undefined || !live.started || live.intent !== undefined) return false;
			live.intent = "retry";
			host.abortAgent(live.agentId);
			return true;
		},
	});

	function replayAt(index: number, key: string): WorkflowJournalEntry | undefined {
		if (!prefixIntact) return undefined;
		const entry = journalEntries[index];
		if (entry === undefined || entry.index !== index || entry.key !== key || !entry.ok) {
			prefixIntact = false;
			return undefined;
		}
		return entry;
	}

	const worker = new Worker(WORKER_SOURCE, {
		eval: true,
		resourceLimits: options.resourceLimits ?? { ...WORKFLOW_RESOURCE_LIMITS },
		workerData: {
			body,
			metaJson: JSON.stringify(meta),
			argsJson: options.args === undefined ? undefined : JSON.stringify(options.args),
			itemCap,
			nestedCap: options.nestedCap ?? WORKFLOW_NESTED_CAP,
		},
	});

	return await new Promise<WorkflowRunResult>((resolve) => {
		const emit = (entries: WorkflowEntry[]) => {
			if (entries.length === 0) return;
			progress.push(...entries);
			options.onProgress?.(entries);
		};

		const respond = (callId: number, ok: boolean, value?: unknown, error?: string, fatal?: boolean) => {
			openLaunches.delete(callId);
			if (settled) return;
			worker.postMessage({ type: "response", callId, ok, value, error, fatal, spent: spentOutputTokens });
		};
		const failCall = (callId: number, error: string, fatal?: boolean) => respond(callId, false, undefined, error, fatal);

		const finish = (result: Omit<WorkflowRunResult, "meta" | "progress" | "agentCount" | "replayedCount">) => {
			if (settled) return;
			settled = true;
			options.signal?.removeEventListener("abort", onAbort);
			releasePause();
			for (const agentId of inflight) host.abortAgent(agentId);
			inflight.clear();
			semaphore.drain();
			const settle = () => resolve({ ...result, meta, progress, agentCount, replayedCount });
			void worker.terminate().then(settle, settle);
		};

		function onAbort() {
			aborted = true;
			finish({ status: "killed", error: "Workflow aborted." });
		}

		if (options.signal) {
			if (options.signal.aborted) {
				onAbort();
				return;
			}
			options.signal.addEventListener("abort", onAbort, { once: true });
		}

		async function handleAgent(callId: number, payload: AgentCallPayload): Promise<void> {
			if ("model" in payload) return failCall(callId, MODEL_OVERRIDE_ERROR, true);
			if (payload.isolation !== undefined && host.supportsIsolation === false) {
				return failCall(callId, "This workflow host always uses the current working tree; remove opts.isolation.", true);
			}
			const runGate = host.runGate?.bind(host);
			const resumeAgent = host.resumeAgent?.bind(host);
			if (payload.gate !== undefined && runGate === undefined) {
				return failCall(callId, "This workflow host cannot run gate commands.", true);
			}
			if (payload.resume !== undefined && resumeAgent === undefined) {
				return failCall(callId, "This workflow host cannot resume agents.", true);
			}

			let resumed: CompletedChild | undefined;
			if (payload.resume !== undefined) {
				resumed = completedByLabel.get(payload.resume);
				if (resumed === undefined) {
					const known = [...completedByLabel.keys()];
					return failCall(
						callId,
						replayedCount > 0
							? `agent() opts.resume: "${payload.resume}" was replayed from the resume journal, not run, so there is ` +
									"no conversation in this run to continue. Re-run without resumeFromRunId."
							: `agent() opts.resume: no agent has completed under the label "${payload.resume}" in this run. ${
									known.length === 0 ? "No agent has completed yet." : `Known labels: ${known.map((l) => `"${l}"`).join(", ")}.`
								}`,
						true,
					);
				}
			}

			let compiledSchema: CompiledSchema | undefined;
			if (payload.schema !== undefined) {
				const compilation = compileJsonSchema(payload.schema);
				if (!compilation.ok) return failCall(callId, compilation.message, true);
				compiledSchema = compilation.compiled;
			}

			if (agentCount >= agentCap) {
				return failCall(callId, `Workflow exceeded its cap of ${agentCap} agents.`, true);
			}
			const index = agentCount++;
			const agentId = resumed?.agentId ?? `wf-agent-${index}`;
			const label = payload.label ?? resumed?.label ?? derivedLabel(payload.prompt);
			const agentType = resumed?.agentType ?? payload.agentType ?? "worker";
			const model = resumed?.model;
			const isolation = resumed !== undefined ? resumed.isolation : payload.isolation;
			openLaunches.set(callId, label);

			const base: WorkflowAgentEntry = {
				type: "workflow_agent",
				index,
				label,
				state: "start",
				agentId,
				agentType,
				promptPreview: preview(payload.prompt),
				...(model !== undefined ? { model } : {}),
				...(isolation !== undefined ? { isolation } : {}),
				...(payload.phaseIndex !== undefined ? { phaseIndex: payload.phaseIndex } : {}),
				...(payload.phaseTitle !== undefined ? { phaseTitle: payload.phaseTitle } : {}),
			};

			const queuedAt = Date.now();
			emit([{ ...base, queuedAt }]);

			const keyInput: JournalKeyInput = {
				...payload,
				schema: payload.schema !== undefined ? JSON.stringify(payload.schema) : undefined,
			};
			const key = journalKey(keyInput);
			let replayed = replayAt(index, key);
			if (replayed !== undefined && compiledSchema !== undefined) {
				if (!applySchema({ ok: true, text: replayed.text ?? "" }, compiledSchema).ok) {
					prefixIntact = false;
					replayed = undefined;
				}
			}
			if (replayed !== undefined) {
				replayedCount++;
				const replayedText = replayed.text ?? "";
				const at = Date.now();
				emit([
					{
						...base,
						queuedAt,
						startedAt: at,
						lastProgressAt: at,
						durationMs: 0,
						state: "done",
						cached: true,
						resultPreview: preview(replayedText),
					},
				]);
				openLaunches.delete(callId);
				recordJournal?.({ index, key: replayed.key, ok: true, text: replayedText });
				respond(callId, true, replayedText);
				return;
			}

			const resumeMark = payload.resume !== undefined ? ({ resumed: true } as const) : {};
			const settleSkipped = (extra: Partial<WorkflowAgentEntry>) => {
				recordJournal?.({ index, key, ok: false, ...resumeMark });
				emit([{ ...base, queuedAt, ...extra, state: "error", skipped: true, error: "Skipped by user." }]);
				respond(callId, true, null);
			};

			const live: LiveAgent = { agentId, started: false };
			liveAgents.set(index, live);
			const intent = (): LiveAgent["intent"] => live.intent;
			let attempt = 1;
			try {
				for (;;) {
					await pauseGate(live);
					if (intent() === "skip") return settleSkipped({});

					await semaphore.acquire();
					if (aborted || settled) {
						semaphore.release();
						return failCall(callId, "Workflow aborted.", true);
					}
					if (isPaused() && !aborted && !settled) {
						semaphore.release();
						continue;
					}
					if (intent() === "skip") {
						semaphore.release();
						return settleSkipped({});
					}

					const attemptMark = attempt > 1 ? { attempt, lastAttemptReason: "user-retry" as const } : {};
					const startedAt = Date.now();
					emit([{ ...base, queuedAt, startedAt, ...attemptMark }]);

					const previousTokens = base.tokens ?? 0;
					const previousToolCalls = base.toolCalls ?? 0;
					const updateCounters: NonNullable<WorkflowSpawnRequest["onProgress"]> = (info) => {
						if (info.tokens !== undefined) base.tokens = previousTokens + info.tokens;
						if (info.toolCalls !== undefined) base.toolCalls = previousToolCalls + info.toolCalls;
					};
					let acceptingProgress = true;
					const onProgress: WorkflowSpawnRequest["onProgress"] = (info) => {
						if (!acceptingProgress || settled) return;
						updateCounters(info);
						options.onProgress?.([{ ...base, queuedAt, startedAt, ...attemptMark, lastProgressAt: Date.now() }]);
					};
					const onResolved: NonNullable<WorkflowSpawnRequest["onResolved"]> = (info) => {
						if (!acceptingProgress || settled) return;
						if (info.recordId !== undefined) base.recordId = info.recordId;
						if (info.modelName !== undefined) base.model = info.modelName;
						if (info.modelId !== undefined) base.modelId = info.modelId;
						if (info.thinking !== undefined) base.thinking = info.thinking;
						if (info.requestedThinking !== undefined) base.requestedThinking = info.requestedThinking;
						if (info.requestedModel !== undefined) base.requestedModel = info.requestedModel;
						emit([{ ...base, queuedAt, startedAt, ...attemptMark, lastProgressAt: Date.now() }]);
					};

					live.started = true;
					inflight.add(agentId);

					let result: WorkflowSpawnResult;
					try {
						result =
							resumed !== undefined && resumeAgent !== undefined
								? await resumeAgent(resumed.agentId, payload.prompt, onResolved, onProgress)
								: await host.spawnAgent({
										agentId,
										index,
										prompt: payload.prompt,
										label,
										agentType,
										...(payload.effort !== undefined ? { effort: payload.effort } : {}),
										...(compiledSchema !== undefined ? { schema: compiledSchema } : {}),
										...(isolation !== undefined ? { isolation } : {}),
										...(payload.phaseIndex !== undefined ? { phaseIndex: payload.phaseIndex } : {}),
										...(payload.phaseTitle !== undefined ? { phaseTitle: payload.phaseTitle } : {}),
										...(payload.gate !== undefined ? { gate: payload.gate } : {}),
										onResolved,
										onProgress,
									});
						updateCounters(result);
						if (result.ok) {
							completedByLabel.set(label, {
								agentId,
								label,
								agentType,
								...(base.model !== undefined ? { model: base.model } : {}),
								...(isolation !== undefined ? { isolation } : {}),
							});
							if (compiledSchema !== undefined) result = applySchema(result, compiledSchema);
							if (result.ok && payload.gate !== undefined && runGate !== undefined) {
								result = await applyGate(result, payload.gate, agentId, runGate);
							}
						}
					} catch (error) {
						result = { ok: false, error: errorMessage(error) };
					} finally {
						acceptingProgress = false;
						inflight.delete(agentId);
						live.started = false;
						semaphore.release();
					}

					if (settled) return;
					spentOutputTokens += result.outputTokens ?? 0;

					if (intent() === "retry" && !aborted) {
						live.intent = undefined;
						attempt++;
						emit([{ ...base, queuedAt, attempt, lastAttemptReason: "user-retry" }]);
						continue;
					}

					const finishedAt = Date.now();
					const common = {
						...base,
						queuedAt,
						startedAt,
						...attemptMark,
						lastProgressAt: finishedAt,
						durationMs: finishedAt - startedAt,
					};

					if (result.ok) {
						const text = result.text ?? "";
						emit([{ ...common, state: "done", resultPreview: preview(text) }]);
						recordJournal?.({ index, key, ok: true, text, ...resumeMark });
						respond(callId, true, text);
						return;
					}
					recordJournal?.({ index, key, ok: false, ...resumeMark });
					emit([
						{
							...common,
							state: "error",
							error: result.error ?? "Agent failed.",
							...(result.skipped ? { skipped: true } : {}),
						},
					]);
					respond(callId, true, null);
					return;
				}
			} finally {
				liveAgents.delete(index);
			}
		}

		async function handleLoadWorkflow(callId: number, ref: WorkflowScriptRef): Promise<void> {
			const loadWorkflow = host.loadWorkflow?.bind(host);
			if (loadWorkflow === undefined) return failCall(callId, "This workflow host cannot run nested workflows.", true);
			let source: WorkflowScriptSource;
			try {
				source = await loadWorkflow(ref);
			} catch (error) {
				return failCall(callId, errorMessage(error));
			}
			if (!source.ok) return failCall(callId, source.message);
			try {
				const child = validateScript(source.script);
				respond(callId, true, { name: child.meta.name, metaJson: JSON.stringify(child.meta), body: child.body });
			} catch (error) {
				failCall(callId, errorMessage(error));
			}
		}

		worker.on("message", (message: WorkerMessage) => {
			if (settled) return;
			switch (message.type) {
				case "progress":
					emit(message.entries);
					break;
				case "call":
					if (message.method === "workflow") void handleLoadWorkflow(message.callId, message.payload as WorkflowScriptRef);
					else if (message.method !== "agent") failCall(message.callId, `Unknown workflow host method "${message.method}".`, true);
					else void handleAgent(message.callId, message.payload as AgentCallPayload);
					break;
				case "complete": {
					const unawaited = [...openLaunches.values()];
					if (unawaited.length > 0) finish({ status: "failed", error: unawaitedLaunchMessage(unawaited) });
					else
						finish({
							status: "completed",
							...(message.resultJson === undefined ? {} : { value: JSON.parse(message.resultJson) }),
						});
					break;
				}
				case "error":
					finish({ status: "failed", error: message.message });
					break;
			}
		});

		worker.on("error", (error) => {
			finish({ status: "failed", error: errorMessage(error) });
		});

		worker.on("exit", () => {
			finish({ status: "failed", error: "Workflow worker exited before completing." });
		});
	});
}
