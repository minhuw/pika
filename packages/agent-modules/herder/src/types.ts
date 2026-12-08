export type ErrorClass = "transient" | "rate_limit" | "usage_limit" | "stall" | "timeout" | "auth" | "invalid_output" | "fatal";

export class AgentError extends Error {
	readonly errorClass: ErrorClass;
	readonly transcriptRef?: string;
	constructor(errorClass: ErrorClass, message: string, options?: ErrorOptions & { transcriptRef?: string }) {
		super(message, options);
		this.name = "AgentError";
		this.errorClass = errorClass;
		if (options?.transcriptRef) this.transcriptRef = options.transcriptRef;
	}
}

export interface CheckSpec { id: string; command: string; timeoutMs: number; integrate: boolean }
export interface CheckResult { id: string; commit: string; exitCode: number | null; timedOut: boolean; durationMs: number; tail: string; logRef: string; passed: boolean }
export interface RoleDefinition { name: string; description: string; write: boolean; tools: string[]; model: string; thinking: string; prompt: string; sha256: string }
export interface StepIdentityInfo { key: string; id: string; task?: string; attempt: number; launch?: number }
export interface StepSessionInfo { id: string; file?: string }
export interface AgentRunRequest {
	role: RoleDefinition; prompt: string; cwd: string; schema?: object; signal: AbortSignal; timeoutMs: number; stallMs: number;
	onEvent?: (kind: string) => void; effort?: string; step?: StepIdentityInfo; onSession?: (session: StepSessionInfo) => void;
	onLiveSession?: (session: object | undefined) => void;
}
export interface AgentRunResult { text: string; data?: unknown; usage?: Usage; transcriptRef?: string }
export interface AgentRunner { run(request: AgentRunRequest): Promise<AgentRunResult> }
export interface Usage { input: number; output: number; cost?: number }

export interface Vcs {
	commonDir(): string; topLevel(): string; head(): string; currentBranch(): string | null;
	isClean(path?: string): boolean; checkoutTree(): string;
	addWorktree(path: string, commit: string): void; resetWorktree?(path: string, commit: string): void;
	removeWorktree(path: string): void; worktreeHead(path: string): string;
	snapshot(path: string, message: string, base?: string): string | null;
	readRef(ref: string): string | null; updateRef(ref: string, value: string, expectedOld?: string | null): void;
	deleteRefs(prefix: string): void; resolve(rev: string): string;
	treeOf(commit: string): string; parentsOf(commit: string): string[]; trailers(commit: string): Record<string, string>;
	message(commit: string): string;
	mergeTree(ours: string, theirs: string, mergeBase?: string): { clean: boolean; tree: string; conflicts: string[] };
	commitTree(tree: string, parents: string[], message: string): string;
	revList(range: string): string[]; diffStat(range: string): string; changedLines(range: string): number;
	ignoredCollisions(from: string, to: string): string[];
	fastForward(commit: string): void; applyDiff(from: string, to: string): void;
}

export type FaultPoint = "before-worktree" | "after-agent" | "after-commit" | "after-ref" | "after-journal" | "after-merge-commit" | "before-ref-advance" | "after-ref-advance";
export interface Faults { hit(point: FaultPoint, key: string): void }
export const noFaults: Faults = { hit() {} };
export interface OutputStore { put(content: string | Uint8Array): string; read(ref: string): string }
export interface Limits {
	concurrentAgents: number; concurrentWriters: number; agentsPerLaunch: number; agentsPerRun: number; itemsPerCall: number;
	timeoutMs: number; stallMs: number; retryBackoffMs: number[]; stallRestarts: number;
}

export interface AgentOptions {
	id?: string; label?: string; phase?: string; task?: string; role?: string; write?: boolean; base?: string;
	schema?: object; gate?: string | string[]; fresh?: boolean; timeoutMs?: number; stallMs?: number; effort?: string;
}
export const AGENT_OPTION_KEYS = ["id", "label", "phase", "task", "role", "write", "base", "schema", "gate", "fresh", "timeoutMs", "stallMs", "effort"] as const satisfies readonly (keyof AgentOptions)[];
export interface IntegrateOptions { message: string; task?: string; checks?: string[] }
export const INTEGRATE_OPTION_KEYS = ["message", "task", "checks"] as const satisfies readonly (keyof IntegrateOptions)[];

export type StepStatus = "ok" | "no_changes" | "gate_failed" | "failed" | "stopped";
export interface StepResult {
	status: StepStatus; key: string; text?: string; data?: unknown; commit?: string; checks?: CheckResult[];
	error?: { class: ErrorClass; message: string }; reused: boolean; warning?: string;
}
export interface IntegrateResult { status: "integrated" | "conflict" | "checks_failed"; head?: string; conflicts?: string[]; checks?: CheckResult[] }
export interface WorkflowBridge {
	prepare?(prompt: string, opts: AgentOptions): unknown;
	agent(prompt: string, opts: AgentOptions, prepared?: unknown): Promise<StepResult>;
	integrate(source: StepResult | string, opts: IntegrateOptions): Promise<IntegrateResult>;
	log(message: string): void; phase(title: string): void;
}

export type StepCompletedStatus = "ok" | "no_changes" | "gate_failed";
export type LaunchStatus = "completed" | "failed" | "stopped";
export type CriterionStatus = "met" | "not_met" | "cant_tell";
export type Verdict = "met" | "not_met" | "blocked";
export type DeliveryMode = "series" | "branch" | "squash" | "uncommitted";
export type RunStatus = "delivered" | "abandoned" | "failed";
export type CheckPurpose = "gate" | "integrate" | "verify" | "deliver" | "manual";
export interface CriterionResult { id: string; status: CriterionStatus; evidence: string }
export interface Gap { kind: "missing" | "partial" | "contradicts" | "unrequested"; criteria: string[]; text: string }

interface EventBase { v: 1; at: string }
export interface RunStartedEvent extends EventBase { t: "run.started"; runId: string; title: string; base: string; runtime: string; repo: string; sessionId?: string }
export interface GoalApprovedEvent extends EventBase { t: "goal.approved"; sha256: string; checks: CheckSpec[]; approvedBy: "user" | "standing"; authorization?: string; grant?: string }
export interface PlanUpdatedEvent extends EventBase { t: "plan.updated"; sha256: string }
export interface ScriptLaunchedEvent extends EventBase { t: "script.launched"; launch: number; scriptSha256: string; args: unknown; head: string; resumes?: number }
export interface ScriptSettledEvent extends EventBase { t: "script.settled"; launch: number; status: LaunchStatus; reused: number; changed: number; new: number; resultRef?: string; error?: string }
export interface StepStartedEvent extends EventBase { t: "step.started"; key: string; id: string; occurrence: number; fingerprint: string; attempt: number; role: string; write: boolean; base: string; task?: string; launch?: number; label?: string; phase?: string; sessionId?: string; sessionFile?: string }
export interface StepCompletedEvent extends EventBase { t: "step.completed"; key: string; fingerprint: string; status: StepCompletedStatus; text?: string; textRef?: string; data?: unknown; commit?: string; ref?: string; checks?: CheckResult[]; usage?: Usage; warning?: string; transcriptRef?: string; sessionId?: string; sessionFile?: string }
export interface StepFailedEvent extends EventBase { t: "step.failed"; key: string; fingerprint: string; attempt: number; errorClass: ErrorClass | "stopped"; message: string; final: boolean; transcriptRef?: string; sessionId?: string; sessionFile?: string }
export interface CheckCompletedEvent extends EventBase { t: "check.completed"; checkId: string; commit: string; exitCode: number | null; timedOut: boolean; durationMs: number; logRef: string; tail: string; purpose?: CheckPurpose; key?: string }
export interface IntegrateCompletedEvent extends EventBase { t: "integrate.completed"; key: string; from: string; source: string; head: string; tree: string; message: string; task?: string; checks: CheckResult[] }
export interface IntegrateFailedEvent extends EventBase { t: "integrate.failed"; key: string; from: string; source: string; reason: "conflict" | "checks_failed" | "error"; conflicts?: string[]; checks?: CheckResult[]; message?: string; task?: string; error?: string }
export interface VerifyCompletedEvent extends EventBase { t: "verify.completed"; head: string; checks: CheckResult[]; verdict: Verdict; criteria: CriterionResult[]; verifierRan: boolean; gaps?: Gap[] }
export interface DecisionRecordedEvent extends EventBase { t: "decision.recorded"; question: string; answer: string }
export interface DeliveryStartedEvent extends EventBase { t: "delivery.started"; mode: DeliveryMode; target: string; tip: string; onto: string; commits: string[]; rebasedOnto?: string; curated?: boolean }
export interface DeliveryCompletedEvent extends EventBase { t: "delivery.completed"; mode: DeliveryMode; target: string; tip: string; commits: string[]; rebasedOnto?: string; checks?: CheckResult[]; curated?: boolean }
export interface RunFinishedEvent extends EventBase { t: "run.finished"; status: RunStatus; reason: string }

export type JournalEvent =
	| RunStartedEvent | GoalApprovedEvent | PlanUpdatedEvent | ScriptLaunchedEvent | ScriptSettledEvent
	| StepStartedEvent | StepCompletedEvent | StepFailedEvent | CheckCompletedEvent
	| IntegrateCompletedEvent | IntegrateFailedEvent | VerifyCompletedEvent
	| DecisionRecordedEvent | DeliveryStartedEvent | DeliveryCompletedEvent | RunFinishedEvent;
export type JournalEventType = JournalEvent["t"];
export type JournalInput<E extends JournalEvent = JournalEvent> = E extends JournalEvent ? Omit<E, "v" | "at"> : never;
