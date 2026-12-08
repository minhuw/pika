import type {
	CheckCompletedEvent, CheckSpec, DecisionRecordedEvent, DeliveryCompletedEvent, DeliveryStartedEvent, GoalApprovedEvent,
	IntegrateCompletedEvent, IntegrateFailedEvent, JournalEvent, RunFinishedEvent, ScriptLaunchedEvent, ScriptSettledEvent,
	StepCompletedEvent, StepFailedEvent, StepStartedEvent, VerifyCompletedEvent,
} from "../types.ts";
import { failedCheckIds } from "../utils.ts";

export type RunOverallStatus = "drafting" | "approved" | "delivered" | "abandoned" | "failed";
type StepState = "running" | "ok" | "no_changes" | "gate_failed" | "failed" | "stopped";
type TaskState = "pending" | "running" | "ready" | "failed" | "integrated";

interface LaunchRecord { launch: number; launched: ScriptLaunchedEvent; settled?: ScriptSettledEvent }
interface StepRecord { key: string; status: StepState; started?: StepStartedEvent; completed?: StepCompletedEvent; failed?: StepFailedEvent; task?: string; sessionId?: string; sessionFile?: string }
export interface GateFailedCommit { commit: string; key: string; id?: string; failedChecks: string[] }
export interface TaskRecord { id: string; status: TaskState; lastStep?: string; integratedCommit?: string; steps: string[] }
export type HistoryEvent =
	| ScriptSettledEvent | StepCompletedEvent | StepFailedEvent | CheckCompletedEvent | IntegrateCompletedEvent
	| IntegrateFailedEvent | VerifyCompletedEvent | DecisionRecordedEvent | DeliveryCompletedEvent | RunFinishedEvent;

export interface RunState {
	runId?: string; title?: string; base?: string; repo?: string; runtime?: string; sessionId?: string;
	status: RunOverallStatus;
	goal?: { sha256: string; checks: CheckSpec[]; event: GoalApprovedEvent };
	planSha256?: string;
	launches: Map<number, LaunchRecord>;
	steps: Map<string, StepRecord>;
	completions: Map<string, StepCompletedEvent>;
	gateFailedCommits: Map<string, GateFailedCommit>;
	liveAgentStarts: number;
	integrations: IntegrateCompletedEvent[];
	integrationFailures: IntegrateFailedEvent[];
	integrationHead?: string;
	checks: CheckCompletedEvent[];
	verification?: VerifyCompletedEvent;
	decisions: DecisionRecordedEvent[];
	deliveryStarted?: DeliveryStartedEvent;
	delivery?: DeliveryCompletedEvent;
	finished?: RunFinishedEvent;
	tasks: Map<string, TaskRecord>;
	history: HistoryEvent[];
}

const completionId = (key: string, fingerprint: string) => JSON.stringify([key, fingerprint]);

function sessionOf(...events: Array<StepStartedEvent | StepCompletedEvent | StepFailedEvent | undefined>): Pick<StepRecord, "sessionId" | "sessionFile"> {
	const event = events.find((e) => e?.sessionId !== undefined);
	return !event ? {} : event.sessionFile !== undefined ? { sessionId: event.sessionId, sessionFile: event.sessionFile } : { sessionId: event.sessionId };
}

export const findCompletion = (state: RunState, key: string, fingerprint: string): StepCompletedEvent | undefined =>
	state.completions.get(completionId(key, fingerprint));
export const findGateFailedCommit = (state: RunState, commit: string): GateFailedCommit | undefined =>
	state.gateFailedCommits.get(commit);
export const findIntegration = (state: RunState, key: string): IntegrateCompletedEvent | undefined =>
	state.integrations.findLast((event) => event.key === key);

export function fold(events: readonly JournalEvent[]): RunState {
	const state: RunState = {
		status: "drafting", launches: new Map(), steps: new Map(), completions: new Map(), gateFailedCommits: new Map(),
		liveAgentStarts: 0, integrations: [], integrationFailures: [], checks: [], decisions: [], tasks: new Map(), history: [],
	};
	const outcomes = new Map<string, boolean>();
	const task = (id: string): TaskRecord => {
		let record = state.tasks.get(id);
		if (!record) state.tasks.set(id, record = { id, status: "pending", steps: [] });
		return record;
	};
	const settleTask = (key: string, ok: boolean) => { const id = state.steps.get(key)?.task; if (id !== undefined) outcomes.set(id, ok); };
	const matchStarted = (key: string, fingerprint: string) => {
		const previous = state.steps.get(key);
		return { previous, started: previous?.started?.fingerprint === fingerprint ? previous.started : undefined };
	};

	for (const event of events) {
		switch (event.t) {
			case "run.started":
				if (state.runId === undefined) {
					Object.assign(state, { runId: event.runId, title: event.title, base: event.base, repo: event.repo, runtime: event.runtime });
					if (event.sessionId !== undefined) state.sessionId = event.sessionId;
				}
				break;
			case "goal.approved": state.goal = { sha256: event.sha256, checks: event.checks, event }; break;
			case "plan.updated": state.planSha256 = event.sha256; break;
			case "script.launched": state.launches.set(event.launch, { launch: event.launch, launched: event }); break;
			case "script.settled": {
				const record = state.launches.get(event.launch);
				if (record) record.settled = event;
				state.history.push(event);
				break;
			}
			case "step.started": {
				if (event.attempt === 1) state.liveAgentStarts++;
				const previous = state.steps.get(event.key);
				state.steps.set(event.key, { key: event.key, status: "running", started: event, task: event.task ?? previous?.task, ...sessionOf(event) });
				if (event.task !== undefined) {
					const record = task(event.task);
					record.lastStep = event.key;
					if (!record.steps.includes(event.key)) record.steps.push(event.key);
				}
				break;
			}
			case "step.completed": {
				const { previous, started } = matchStarted(event.key, event.fingerprint);
				state.steps.set(event.key, { key: event.key, status: event.status, started, completed: event, task: previous?.task, ...sessionOf(event, started) });
				state.completions.set(completionId(event.key, event.fingerprint), event);
				if (event.status === "gate_failed" && event.commit !== undefined) {
					const existing = state.gateFailedCommits.get(event.commit);
					const failedChecks = [...new Set([...(existing?.failedChecks ?? []), ...failedCheckIds(event.checks)])];
					const id = started?.id ?? existing?.id;
					state.gateFailedCommits.set(event.commit, { commit: event.commit, key: event.key, ...(id !== undefined ? { id } : {}), failedChecks });
				}
				settleTask(event.key, event.status !== "gate_failed");
				state.history.push(event);
				break;
			}
			case "step.failed": {
				const { previous, started } = matchStarted(event.key, event.fingerprint);
				state.steps.set(event.key, { key: event.key, status: event.errorClass === "stopped" ? "stopped" : "failed", started, failed: event, task: previous?.task, ...sessionOf(event, started) });
				if (event.final || event.errorClass === "stopped") settleTask(event.key, false);
				state.history.push(event);
				break;
			}
			case "check.completed": state.checks.push(event); state.history.push(event); break;
			case "integrate.completed":
				state.integrations.push(event);
				state.integrationHead = event.head;
				if (event.task !== undefined) { task(event.task).integratedCommit = event.head; outcomes.set(event.task, true); }
				state.history.push(event);
				break;
			case "integrate.failed":
				state.integrationFailures.push(event);
				if (event.task !== undefined) { task(event.task); outcomes.set(event.task, false); }
				state.history.push(event);
				break;
			case "verify.completed": state.verification = event; state.history.push(event); break;
			case "decision.recorded": state.decisions.push(event); state.history.push(event); break;
			case "delivery.started": state.deliveryStarted = event; break;
			case "delivery.completed": state.delivery = event; state.history.push(event); break;
			case "run.finished": state.finished = event; state.history.push(event); break;
		}
	}
	state.integrationHead ??= state.base;
	state.status = state.finished?.status ?? (state.delivery ? "delivered" : state.goal ? "approved" : "drafting");
	for (const record of state.tasks.values()) {
		const outcome = outcomes.get(record.id);
		record.status = record.integratedCommit !== undefined ? "integrated"
			: record.steps.some((key) => state.steps.get(key)?.status === "running") ? "running"
			: outcome === undefined ? "pending" : outcome ? "ready" : "failed";
	}
	return state;
}
