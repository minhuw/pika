import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import {
	collapseSpace,
	errorMessage,
	HERDER_LAUNCH_MESSAGE_TYPE,
	HERDER_RUN_EVENT,
	isPlainObject,
	type ThinkingLevel,
	type WorkerErrorClass,
	type WorkerUsage,
} from "../types.ts";
import { HERDER_DIR, REF_ROOT, type Vcs } from "../vcs.ts";

export { collapseSpace, errorMessage, HERDER_DIR, HERDER_LAUNCH_MESSAGE_TYPE, HERDER_RUN_EVENT, isPlainObject, REF_ROOT };

export const HERDER_VERSION = "2.0.0";
export const JOURNAL_SCHEMA_VERSION = 1;
export const STEP_KEY_VERSION = 1;

export const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_FIX_ATTEMPTS = 3;
export const LOCK_STALE_MS = 2 * 60_000;
export const LOCK_HEARTBEAT_MS = 30_000;
export const VERIFIER_DIFF_LINES = 80;

export const DEFAULT_ROLE = "worker";
export const HERDER_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const BUILTIN_ROLES = ["worker", "tester", "verifier", "resolver", "curator", "explorer"] as const;
export const CHECK_TAIL_LINES = 40;
export const CHECK_ERROR_LINES = 20;
export const INLINE_TEXT_LIMIT = 8_000;
export const FOLLOWUP_RESULT_LIMIT = 4_000;
export const MAX_CLARIFYING_QUESTIONS = 5;
export const TRAILER_STEP = "Herder-Step";
export const TRAILER_FINGERPRINT = "Herder-Fingerprint";
export const TRAILER_REPLY = "Herder-Reply";
export const STATUS_KEY = "herder";
export const RUN_EVENT_DEBOUNCE_MS = 250;

export interface Limits {
	concurrentAgents: number;
	concurrentWriters: number;
	agentsPerLaunch: number;
	agentsPerRun: number;
	itemsPerCall: number;
	timeoutMs: number;
	stallMs: number;
	retryBackoffMs: number[];
	stallRestarts: number;
}

export const LIMITS: Readonly<Limits> = Object.freeze({
	concurrentAgents: Math.min(6, Math.max(1, availableParallelism() - 2)),
	concurrentWriters: 4,
	agentsPerLaunch: 100,
	agentsPerRun: 400,
	itemsPerCall: 1024,
	timeoutMs: 60 * 60_000,
	stallMs: 10 * 60_000,
	retryBackoffMs: Object.freeze([30_000, 2 * 60_000, 8 * 60_000]) as number[],
	stallRestarts: 2,
});

export type HerderErrorClass = WorkerErrorClass | "auth";

export interface CheckSpec {
	id: string;
	command: string;
	timeoutMs: number;
	integrate: boolean;
}

export interface CheckResult {
	id: string;
	commit: string;
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	tail: string;
	logRef: string;
	passed: boolean;
}

export interface OutputStore {
	put(content: string | Uint8Array): string;
	read(ref: string): string;
}

export type FaultPoint =
	| "before-worktree"
	| "after-agent"
	| "after-commit"
	| "after-ref"
	| "after-journal"
	| "after-merge-commit"
	| "before-ref-advance"
	| "after-ref-advance";

export interface Faults {
	hit(point: FaultPoint, key: string): void;
}

export const noFaults: Faults = {
	hit() {},
};

export interface AgentOptions {
	id?: string;
	label?: string;
	phase?: string;
	task?: string;
	role?: string;
	write?: boolean;
	base?: string;
	schema?: object;
	gate?: string | string[];
	fresh?: boolean;
	timeoutMs?: number;
	stallMs?: number;
	effort?: string;
}

export interface IntegrateOptions {
	message: string;
	task?: string;
	checks?: string[];
}

export const INTEGRATE_OPTION_KEYS = ["message", "task", "checks"] as const satisfies readonly (keyof IntegrateOptions)[];

export type StepStatus = "ok" | "no_changes" | "gate_failed" | "failed" | "stopped";
export type StepCompletedStatus = "ok" | "no_changes" | "gate_failed";
export type LaunchStatus = "completed" | "failed" | "stopped";
export type CriterionStatus = "met" | "not_met" | "cant_tell";
export type Verdict = "met" | "not_met" | "blocked";
export type DeliveryMode = "series" | "branch" | "squash" | "uncommitted";
export type RunStatus = "delivered" | "abandoned" | "failed";
export type CheckPurpose = "gate" | "integrate" | "verify" | "deliver" | "manual";

export interface StepResult {
	status: StepStatus;
	key: string;
	text?: string;
	data?: unknown;
	commit?: string;
	checks?: CheckResult[];
	error?: { class: HerderErrorClass; message: string };
	reused: boolean;
	warning?: string;
}

export interface IntegrateResult {
	status: "integrated" | "conflict" | "checks_failed";
	head?: string;
	conflicts?: string[];
	checks?: CheckResult[];
}

export interface CriterionResult {
	id: string;
	status: CriterionStatus;
	evidence: string;
}

export interface Gap {
	kind: "missing" | "partial" | "contradicts" | "unrequested";
	criteria: string[];
	text: string;
}

interface EventBase {
	v: 1;
	at: string;
}

export interface RunStartedEvent extends EventBase {
	t: "run.started";
	runId: string;
	title: string;
	base: string;
	runtime: string;
	repo: string;
	sessionId?: string;
}

export interface GoalApprovedEvent extends EventBase {
	t: "goal.approved";
	sha256: string;
	checks: CheckSpec[];
	approvedBy: "user" | "propose-only" | "standing";
	authorization?: string;
	policy?: string;
	/** @deprecated Legacy alias for `policy`. */
	grant?: string;
}

export interface PlanUpdatedEvent extends EventBase {
	t: "plan.updated";
	sha256: string;
}

export interface ScriptLaunchedEvent extends EventBase {
	t: "script.launched";
	launch: number;
	scriptSha256: string;
	args: unknown;
	head: string;
	resumes?: number;
}

export interface ScriptSettledEvent extends EventBase {
	t: "script.settled";
	launch: number;
	status: LaunchStatus;
	reused: number;
	changed: number;
	new: number;
	resultRef?: string;
	error?: string;
}

export interface StepStartedEvent extends EventBase {
	t: "step.started";
	key: string;
	id: string;
	occurrence: number;
	fingerprint: string;
	attempt: number;
	role: string;
	write: boolean;
	base: string;
	task?: string;
	launch?: number;
	label?: string;
	phase?: string;
	sessionId?: string;
	sessionFile?: string;
}

export interface StepCompletedEvent extends EventBase {
	t: "step.completed";
	key: string;
	fingerprint: string;
	status: StepCompletedStatus;
	text?: string;
	textRef?: string;
	data?: unknown;
	commit?: string;
	ref?: string;
	checks?: CheckResult[];
	usage?: WorkerUsage;
	warning?: string;
	transcriptRef?: string;
	sessionId?: string;
	sessionFile?: string;
}

export interface StepFailedEvent extends EventBase {
	t: "step.failed";
	key: string;
	fingerprint: string;
	attempt: number;
	errorClass: HerderErrorClass | "stopped";
	message: string;
	final: boolean;
	transcriptRef?: string;
	sessionId?: string;
	sessionFile?: string;
}

export interface CheckCompletedEvent extends EventBase {
	t: "check.completed";
	checkId: string;
	commit: string;
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	logRef: string;
	tail: string;
	purpose?: CheckPurpose;
	key?: string;
}

export interface IntegrateCompletedEvent extends EventBase {
	t: "integrate.completed";
	key: string;
	from: string;
	source: string;
	head: string;
	tree: string;
	message: string;
	task?: string;
	checks: CheckResult[];
}

export interface IntegrateFailedEvent extends EventBase {
	t: "integrate.failed";
	key: string;
	from: string;
	source: string;
	reason: "conflict" | "checks_failed" | "error";
	conflicts?: string[];
	checks?: CheckResult[];
	message?: string;
	task?: string;
	error?: string;
}

export interface VerifyCompletedEvent extends EventBase {
	t: "verify.completed";
	head: string;
	checks: CheckResult[];
	verdict: Verdict;
	criteria: CriterionResult[];
	verifierRan: boolean;
	gaps?: Gap[];
}

export interface DecisionRecordedEvent extends EventBase {
	t: "decision.recorded";
	question: string;
	answer: string;
}

export interface DeliveryStartedEvent extends EventBase {
	t: "delivery.started";
	mode: DeliveryMode;
	target: string;
	tip: string;
	onto: string;
	commits: string[];
	rebasedOnto?: string;
	curated?: boolean;
}

export interface DeliveryCompletedEvent extends EventBase {
	t: "delivery.completed";
	mode: DeliveryMode;
	target: string;
	tip: string;
	commits: string[];
	rebasedOnto?: string;
	checks?: CheckResult[];
	curated?: boolean;
}

export interface RunFinishedEvent extends EventBase {
	t: "run.finished";
	status: RunStatus;
	reason: string;
}

export type JournalEvent =
	| RunStartedEvent
	| GoalApprovedEvent
	| PlanUpdatedEvent
	| ScriptLaunchedEvent
	| ScriptSettledEvent
	| StepStartedEvent
	| StepCompletedEvent
	| StepFailedEvent
	| CheckCompletedEvent
	| IntegrateCompletedEvent
	| IntegrateFailedEvent
	| VerifyCompletedEvent
	| DecisionRecordedEvent
	| DeliveryStartedEvent
	| DeliveryCompletedEvent
	| RunFinishedEvent;

export type JournalEventType = JournalEvent["t"];
export type JournalInput<E extends JournalEvent = JournalEvent> = E extends JournalEvent ? Omit<E, "v" | "at"> : never;

// ---------------------------------------------------------------------------
// Paths & Refs

export interface RunPaths {
	root: string;
	dir: string;
	goal: string;
	plan: string;
	progress: string;
	notes: string;
	scripts: string;
	journal: string;
	outputs: string;
	lock: string;
	sessions: string;
	worktrees: string;
}

const RUN_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

export const isRunId = (value: string): boolean => RUN_ID_RE.test(value);

function assertRunId(runId: string): void {
	if (!isRunId(runId)) throw new Error(`invalid run id: ${JSON.stringify(runId)}`);
}

export const newRunId = (now = new Date()): string =>
	`${now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${randomBytes(2).toString("hex")}`;

export const herderRoot = (commonDir: string): string => join(resolve(commonDir), HERDER_DIR);
export const runsDir = (commonDir: string): string => join(herderRoot(commonDir), "runs");

export function runPaths(commonDir: string, runId: string): RunPaths {
	assertRunId(runId);
	const root = herderRoot(commonDir);
	const dir = join(root, "runs", runId);
	return {
		root,
		dir,
		goal: join(dir, "goal.md"),
		plan: join(dir, "plan.md"),
		progress: join(dir, "progress.md"),
		notes: join(dir, "notes.md"),
		scripts: join(dir, "scripts"),
		journal: join(dir, "journal.jsonl"),
		outputs: join(dir, "outputs"),
		lock: join(dir, "lock"),
		sessions: join(dir, "sessions"),
		worktrees: join(root, "worktrees", runId),
	};
}

export function refPrefix(runId: string): string {
	assertRunId(runId);
	return `${REF_ROOT}/${runId}`;
}

export const baseRef = (runId: string): string => `${refPrefix(runId)}/base`;
export const integrationRef = (runId: string): string => `${refPrefix(runId)}/integration`;
export const curatedRef = (runId: string): string => `${refPrefix(runId)}/curated`;

export function stepRef(runId: string, key: string): string {
	if (!isStepKey(key)) throw new Error(`invalid step key: ${JSON.stringify(key)}`);
	return `${refPrefix(runId)}/steps/${key}`;
}

// ---------------------------------------------------------------------------
// Deterministic Keys & Hashing

function stable(value: unknown): string | undefined {
	if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	const json = (value as { toJSON?: () => unknown }).toJSON;
	if (typeof json === "function") return stable(json.call(value));
	if (Array.isArray(value)) return `[${value.map((item) => stable(item) ?? "null").join(",")}]`;
	const members: string[] = [];
	for (const key of Object.keys(value).sort()) {
		const item = stable((value as Record<string, unknown>)[key]);
		if (item !== undefined) members.push(`${JSON.stringify(key)}:${item}`);
	}
	return `{${members.join(",")}}`;
}

export const stableJson = (value: unknown): string => stable(value) ?? "null";
export const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
export const hashParts = (...parts: string[]): string => sha256Hex(JSON.stringify(parts));
export const stepId = (kind: string, role: string, prompt: string): string => hashParts(kind, role, prompt).slice(0, 12);

export interface FingerprintInput {
	kind: string;
	role: string;
	roleSha: string;
	prompt: string;
	schema?: object;
	write: boolean;
	base: string;
	gates: ReadonlyArray<{ id: string; command: string }>;
}

export function stepFingerprint({ kind, role, roleSha, prompt, schema, write, base, gates }: FingerprintInput): string {
	return sha256Hex(
		stableJson({
			keyVersion: STEP_KEY_VERSION,
			kind,
			role,
			roleSha,
			prompt,
			schema,
			write,
			base,
			gates: gates.map(({ id, command }) => ({ id, command })),
		}),
	);
}

const MAX_KEY_ID = 64;

export function stepKey(id: string, occurrence: number): string {
	if (!Number.isSafeInteger(occurrence) || occurrence < 0) throw new Error(`invalid step occurrence: ${occurrence}`);
	let safe = id
		.replace(/[^A-Za-z0-9_.-]/g, "_")
		.replace(/\.{2,}/g, (dots) => "_".repeat(dots.length))
		.replace(/^[.-]/, "_");
	if (safe !== id || !safe || safe.length > MAX_KEY_ID || /[A-Z]/.test(safe)) {
		safe = `${safe.slice(0, MAX_KEY_ID - 9)}_${sha256Hex(id).slice(0, 8)}`;
	}
	return `${safe}-${occurrence}`;
}

export const isStepKey = (key: string): boolean =>
	key.length <= MAX_KEY_ID + 21 && /^[A-Za-z0-9_][A-Za-z0-9_.-]*-\d+$/.test(key) && !key.includes("..");

export const integrationKey = (from: string, source: string, message: string): string => hashParts(from, source, message);

export class Occurrences {
	readonly #seen = new Map<string, number>();

	next(id: string, fingerprint: string): number {
		const key = JSON.stringify([id, fingerprint]);
		const count = this.#seen.get(key) ?? 0;
		this.#seen.set(key, count + 1);
		return count;
	}
}

// ---------------------------------------------------------------------------
// Shared Pure Helpers

export const shortSha12 = (sha: string | undefined, fallback = "—"): string => (sha ? sha.slice(0, 12) : fallback);

export const clipText = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`);

export const sanitizeInline = (text: string, max: number): string =>
	clipText(collapseSpace(text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")), max);

export function readTextOrEmpty(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

export const failedCheckIds = (checks: readonly CheckResult[] | undefined): string[] =>
	(checks ?? []).filter((check) => !check.passed).map((check) => check.id);

export const isFinishedStatus = (status: string): boolean => status === "delivered" || status === "abandoned" || status === "failed";

export const cleanupWarning = (runId: string, error: unknown): string =>
	`cleanup failed (refs/herder/${runId}/ or the run's worktrees may remain): ${errorMessage(error)}`;

export function requireIntegrationHead(vcs: Vcs, runId: string, message = `run ${runId} has no integration ref`): string {
	const head = vcs.readRef(integrationRef(runId));
	if (!head) throw new Error(message);
	return head;
}

export function lockAgeSeconds(heartbeatAt: string, now: Date, clampZero = false): number {
	const age = Math.round((now.getTime() - Date.parse(heartbeatAt)) / 1000);
	return clampZero ? Math.max(0, age) : age;
}

export function combineSignals(a: AbortSignal, b?: AbortSignal): AbortSignal;
export function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined;
export function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
	return a && b ? AbortSignal.any([a, b]) : (a ?? b);
}

export async function raceTimeout<T, F>(promise: Promise<T>, ms: number, onTimeout: F, unref = true): Promise<T | F> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<F>((resolvePromise) => {
		timer = setTimeout(resolvePromise, Math.min(Math.max(ms, 0), 2 ** 31 - 1), onTimeout);
		if (unref) timer.unref?.();
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export function resolveCheckSpecs(
	all: readonly CheckSpec[],
	ids: readonly string[],
	onMissing: (id: string, known: string) => string,
): CheckSpec[] {
	const known = all.map((spec) => spec.id).join(", ");
	return ids.map((id) => {
		const spec = all.find((check) => check.id === id);
		if (!spec) throw new Error(onMissing(id, known));
		return spec;
	});
}

export function gateFailedError(key: string, failedChecks: readonly string[] = [], commit?: string, integrate = false): Error {
	const at = commit ? ` at ${commit.slice(0, 12)}` : "";
	const checks = failedChecks.length ? ` (failed gates: ${failedChecks.join(", ")})` : "";
	return new Error(
		integrate
			? `integrate: step ${key} gate_failed${at}${checks}; its gates did not pass, so it cannot be integrated (base a fix step on its commit and integrate that step)`
			: `Step ${key} is gate_failed${at}${checks}: its gates did not pass, so it cannot be integrated. Base a fix step on its commit and integrate that step.`,
	);
}

export function normalizeThinkingEffort(effort: string | undefined): ThinkingLevel | undefined {
	if (!effort) return undefined;
	const lower = effort.trim().toLowerCase();
	if (lower === "max") return "xhigh";
	if (lower === "off" || lower === "minimal" || lower === "low" || lower === "medium" || lower === "high" || lower === "xhigh") {
		return lower;
	}
	return undefined;
}
