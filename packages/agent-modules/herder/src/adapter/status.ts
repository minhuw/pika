import { parsePlanTasks, type PlanTask } from "../artifacts/plan.ts";
import type { RunState } from "../journal/fold.ts";
import type { LockInfo } from "../run/lock.ts";
import type { RunStore } from "../run/store.ts";
import { clip, isFinishedStatus, lockAgeSeconds, readTextOrEmpty, sanitizeInline, shortSha } from "../utils.ts";
import type { StepActivity } from "./runtime.ts";

export const isFinished = (state: RunState) => isFinishedStatus(state.status);
const verifiedAtHead = (state: RunState, verdict: "met" | "blocked") =>
	state.goal !== undefined && !isFinished(state) && !state.deliveryStarted && !state.delivery
	&& state.verification?.verdict === verdict && state.verification.head === state.integrationHead;
export const isParked = (state: RunState) => verifiedAtHead(state, "met");
export const isBlocked = (state: RunState) => verifiedAtHead(state, "blocked");
export const statusPart = (text: string, max = 48) => sanitizeInline(text, max);

export interface RunEntry { runId: string; state: RunState }
const titled = ({ runId, state }: RunEntry) => `${runId}${state.title ? ` ${clip(state.title, 80)}` : ""}`;

export function parkedLines(runs: readonly RunEntry[]): string[] {
	const parked = runs.filter((run) => isParked(run.state));
	return parked.length ? [
		`Parked runs (verified, waiting for delivery): ${parked.length}`,
		...parked.map((run) => `  ${titled(run)} — verified met at ${shortSha(run.state.verification!.head)}; deliver with /herder deliver ${run.runId}`),
	] : [];
}

export function otherUnfinishedLines(runs: readonly RunEntry[], currentRunId: string, lockOf: (runId: string) => LockInfo | null, sessionId: string): string[] {
	const others = runs.filter((run) => run.runId !== currentRunId && !isParked(run.state));
	return others.length ? [
		`Other unfinished runs: ${others.length}`,
		...others.map((run) => {
			const lock = lockOf(run.runId);
			const holder = !lock ? `unlocked; continue with /herder resume ${run.runId}` : lock.sessionId === sessionId ? "locked by this session" : `locked by session ${lock.sessionId}`;
			return `  ${titled(run)} — ${run.state.status} (${holder})`;
		}),
	] : [];
}

export const severalRunsText = (runs: readonly RunEntry[]): string => [
	`${runs.length} Herder runs are unfinished in this repository and this session holds none of them; name one:`,
	...runs.map((run) => `  ${titled(run)} — ${isParked(run.state) ? "parked (verified met, waiting for delivery)" : `not parked (${run.state.status})`}`),
	"Continue one with /herder resume <runId>, or deliver a parked one with /herder deliver <runId> (herder_deliver { runId }).",
].join("\n");

export const planTasks = (run: RunStore): PlanTask[] => parsePlanTasks(readTextOrEmpty(run.paths.plan));

function taskCounts(state: RunState, tasks: readonly PlanTask[]): { done: number; total: number } {
	const ids = new Set([...tasks.map((t) => t.id), ...state.tasks.keys()]);
	return { done: [...ids].filter((id) => state.tasks.get(id)?.status === "integrated").length, total: ids.size };
}

interface StatusInput {
	state: RunState; tasks: readonly PlanTask[]; running: readonly StepActivity[]; operations?: readonly string[];
	launch?: number; launching?: boolean; stopping?: boolean; phase?: string; log?: string;
}

function stepText(step: StepActivity, showStage = true): string {
	const task = statusPart(step.task ?? "", 16);
	let phase = statusPart(step.phase ?? "", 28);
	const hasTaskPrefix = task && phase.startsWith(`${task}:`);
	if (step.phaseIsGlobal) phase = hasTaskPrefix ? phase.slice(task.length + 1).trim() : "";
	else if (hasTaskPrefix) phase = phase.slice(task.length + 1).trim();
	const label = step.label === step.key && phase ? "" : statusPart(step.label || step.key, 24);
	return statusPart([task, showStage ? statusPart(step.stage ?? "") : "", phase, label && label !== phase ? label : ""].filter(Boolean).join(" ") || step.key, 48);
}

export function statusText({ state, tasks, running, operations = [], launch, launching, stopping, phase, log }: StatusInput): string | undefined {
	if (state.runId === undefined || isFinished(state)) return undefined;
	const parts: string[] = [...operations.slice(0, 2).map((op) => statusPart(op))];
	if (operations.length > 2) parts.push(`+${operations.length - 2} operations`);
	if (running.length > 1 || (running.length && operations.length)) parts.push(`${running.length} ${running.length === 1 ? "step" : "steps"}`);
	const launchLabel = launch === undefined ? "starting launch" : `launch ${launch}`;
	const showLog = !stopping && (launch !== undefined || launching) && log;
	if (showLog) {
		for (const step of running) if (step.stage) parts.push([statusPart(step.task ?? "", 16), statusPart(step.stage)].filter(Boolean).join(" "));
		if (!running.length && !operations.length) parts.push(launchLabel);
		parts.push(`log: ${statusPart(showLog)}`);
	}
	if (running.length) parts.push(...running.slice(0, 2).map((step) => stepText(step, !showLog)));
	if (stopping) parts.push(`stopping launch${launch === undefined ? "" : ` ${launch}`}`);
	else if (launch !== undefined || launching) {
		if (!showLog && !running.length && !operations.length) parts.push(launchLabel);
		if (phase) parts.push(`phase: ${statusPart(phase)}`);
	}
	const verified = state.verification?.head === state.integrationHead ? state.verification : undefined;
	if (!parts.length) parts.push(state.status === "drafting" ? "drafting goal" : verified ? `verified ${verified.verdict}` : "ready");
	const { done, total } = taskCounts(state, tasks);
	return `herder: ${parts.join(" · ")}${total ? ` · ${done}/${total} tasks` : ""}`;
}

interface DescribeOptions { lock: LockInfo | null; sessionId: string; launch?: number; now: Date }

export function describeRun(run: RunStore, state: RunState, tasks: readonly PlanTask[], options: DescribeOptions): string {
	const { lock } = options;
	const holder = !lock ? "none"
		: lock.sessionId === options.sessionId ? "this session"
		: `session ${lock.sessionId} (pid ${lock.pid} on ${lock.host}, heartbeat ${lockAgeSeconds(lock.heartbeatAt, options.now, true)}s ago)`;
	const { done, total } = taskCounts(state, tasks);
	const byId = new Map(tasks.map((t) => [t.id, t.text]));
	const latest = [...state.launches.values()].at(-1);
	const lines = [
		`Herder run ${run.runId}: ${state.title ?? ""}`.trimEnd(),
		`Status: ${state.status}${state.goal ? "" : " (goal not approved)"}; base ${shortSha(state.base)}, integration head ${shortSha(state.integrationHead)}`,
		`Tasks: ${total ? `${done}/${total} integrated` : "none planned"}`,
		...[...new Set([...byId.keys(), ...state.tasks.keys()])].map((id) => `  ${id} ${state.tasks.get(id)?.status ?? "pending"}${byId.has(id) ? ` — ${clip(byId.get(id)!, 80)}` : ""}`),
		`Launches: ${state.launches.size}${latest ? `; latest ${latest.launch} ${options.launch === latest.launch ? "running" : latest.settled ? `${latest.settled.status} (reused ${latest.settled.reused}, changed ${latest.settled.changed}, new ${latest.settled.new})` : "did not settle"}` : ""}`,
		`Verification: ${state.verification ? `${state.verification.verdict} at ${shortSha(state.verification.head)}${state.verification.head === state.integrationHead ? "" : " (head moved since)"}` : "not run"}`,
	];
	if (state.delivery) lines.push(`Delivery: ${state.delivery.mode} to ${state.delivery.target} at ${shortSha(state.delivery.tip)}`);
	if (state.finished) lines.push(`Finished: ${state.finished.status} — ${state.finished.reason}`);
	if (state.decisions.length) lines.push(`Decisions: ${state.decisions.length}`);
	lines.push(`Lock: ${holder}`, `Directory: ${run.paths.dir}`);
	return lines.join("\n");
}

export function runDetails(run: RunStore, state: RunState, tasks: readonly PlanTask[]) {
	return {
		runId: run.runId, title: state.title, status: state.status, goalApproved: state.goal !== undefined,
		base: state.base, integrationHead: state.integrationHead, ...taskCounts(state, tasks),
		launches: [...state.launches.values()].map((r) => ({ launch: r.launch, status: r.settled?.status ?? "unsettled" })),
		verdict: state.verification?.verdict, dir: run.paths.dir,
	};
}
