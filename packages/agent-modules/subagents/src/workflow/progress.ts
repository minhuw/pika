/**
 * progress.ts — Pure workflow progress event-log model, phase grouping, stats, and formatting.
 */

import type { WorkflowMeta, WorkflowPhaseMeta } from "./meta.js";

export type WorkflowEntryState = "start" | "progress" | "done" | "error";

export type WorkflowDisplayState = "queued" | "running" | "done" | "failed" | "skipped" | "blocked" | "interrupted";

export type AttemptReason = "throttled" | "user-retry" | "stalled";

export interface WorkflowPhaseEntry {
	type: "workflow_phase";
	index: number;
	title: string;
}

export interface WorkflowLogEntry {
	type: "workflow_log";
	message: string;
}

export interface WorkflowAgentEntry {
	type: "workflow_agent";
	index: number;
	label: string;
	phaseIndex?: number;
	phaseTitle?: string;
	state: WorkflowEntryState;
	agentId?: string;
	recordId?: string;
	agentType?: string;
	model?: string;
	modelId?: string;
	thinking?: string;
	requestedThinking?: string;
	requestedModel?: string;
	fallbackModel?: string;
	isolation?: "worktree";
	error?: string;
	skipped?: boolean;
	blocked?: boolean;
	cached?: boolean;
	queuedAt?: number;
	startedAt?: number;
	lastProgressAt?: number;
	attempt?: number;
	lastAttemptReason?: AttemptReason;
	promptPreview?: string;
	resultPreview?: string;
	tokens?: number;
	toolCalls?: number;
	durationMs?: number;
}

export type WorkflowEntry = WorkflowPhaseEntry | WorkflowLogEntry | WorkflowAgentEntry;
export type WorkflowRunStatus = "running" | "completed" | "failed" | "killed" | "paused";

export interface CollapsedProgress {
	agents: WorkflowAgentEntry[];
	logs: string[];
	phaseTitles: Map<number, string>;
}

export interface PhaseGroup {
	title: string;
	status: "not-started" | "running" | "done" | "failed";
	agents: WorkflowAgentEntry[];
	doneCount: number;
	totalCount: number;
	tokens: number;
	durationMs: number;
}

export interface WorkflowStats {
	done: number;
	failedCount: number;
	running: boolean;
	total: number;
	started: number;
	complete: boolean;
}

/** Fold the event log into its latest state (agents last-write-wins by index). */
export function collapse(progress: readonly WorkflowEntry[]): CollapsedProgress {
	const agents = new Map<number, WorkflowAgentEntry>();
	const logs: string[] = [];
	const phaseTitles = new Map<number, string>();

	for (const entry of progress) {
		if (entry.type === "workflow_agent") agents.set(entry.index, entry);
		else if (entry.type === "workflow_log") logs.push(entry.message);
		else phaseTitles.set(entry.index, entry.title);
	}
	return { agents: [...agents.values()].sort((a, b) => a.index - b.index), logs, phaseTitles };
}

/** Derive display state for an agent entry given whether the workflow is still active. */
export function displayState(entry: WorkflowAgentEntry, workflowActive: boolean): WorkflowDisplayState {
	if (entry.state === "done") return "done";
	if (entry.state === "error") {
		if (entry.skipped) return "skipped";
		if (entry.blocked) return "blocked";
		return "failed";
	}
	if (!workflowActive) return "interrupted";
	return entry.queuedAt != null && entry.startedAt == null ? "queued" : "running";
}

export function isLive(entry: WorkflowAgentEntry): boolean {
	return entry.state === "start" || entry.state === "progress";
}

function groupByPhase(
	agents: readonly WorkflowAgentEntry[],
	phaseTitles: Map<number, string>,
): { phaseIndex: number; title: string; agents: WorkflowAgentEntry[] }[] | null {
	if (!agents.some((a) => a.phaseIndex != null)) return null;

	const byPhase = new Map<number, { phaseIndex: number; title: string; agents: WorkflowAgentEntry[] }>();
	for (const agent of agents) {
		const phaseIndex = agent.phaseIndex ?? 0;
		let group = byPhase.get(phaseIndex);
		if (!group) {
			group = { phaseIndex, title: phaseTitles.get(phaseIndex) ?? `Phase ${phaseIndex}`, agents: [] };
			byPhase.set(phaseIndex, group);
		}
		group.agents.push(agent);
	}
	return [...byPhase.values()].sort((a, b) => a.phaseIndex - b.phaseIndex);
}

function summarize(group: { title: string; agents: WorkflowAgentEntry[] }): PhaseGroup {
	let done = 0;
	let failed = 0;
	let tokens = 0;
	let minStart = Number.POSITIVE_INFINITY;
	let maxProgress = 0;

	for (const agent of group.agents) {
		if (agent.state === "done") done++;
		else if (agent.state === "error") failed++;
		if (agent.tokens) tokens += agent.tokens;
		if (agent.startedAt != null) {
			if (agent.startedAt < minStart) minStart = agent.startedAt;
			const last = agent.lastProgressAt ?? agent.startedAt;
			if (last > maxProgress) maxProgress = last;
		}
	}

	const total = group.agents.length;
	const finished = done + failed === total && total > 0;
	return {
		title: group.title,
		status: finished ? (failed > 0 ? "failed" : "done") : "running",
		agents: group.agents,
		doneCount: done,
		totalCount: total,
		tokens,
		durationMs: minStart < Number.POSITIVE_INFINITY ? maxProgress - minStart : 0,
	};
}

function placeholder(title: string): PhaseGroup {
	return { title, status: "not-started", agents: [], doneCount: 0, totalCount: 0, tokens: 0, durationMs: 0 };
}

const normalizeTitle = (title: string) => title.toLowerCase().trim();

function mergePhases(
	declared: readonly WorkflowPhaseMeta[] | undefined,
	observed: { phaseIndex: number; title: string; agents: WorkflowAgentEntry[] }[],
): PhaseGroup[] {
	const consumed = new Set<{ phaseIndex: number; title: string; agents: WorkflowAgentEntry[] }>();
	const merged: PhaseGroup[] = [];

	for (const phase of declared ?? []) {
		const wanted = normalizeTitle(phase.title);
		const match = observed.find((group) => {
			if (consumed.has(group)) return false;
			const actual = normalizeTitle(group.title);
			return actual === wanted || actual.startsWith(wanted) || wanted.startsWith(actual);
		});
		if (match) {
			consumed.add(match);
			merged.push(summarize(match));
		} else {
			merged.push(placeholder(phase.title));
		}
	}

	for (const group of observed) {
		if (!consumed.has(group)) merged.push(summarize(group));
	}
	return merged;
}

/** Build phase groups for rendering, collapsing unphased runs into a single "Agents" group. */
export function buildPhaseGroups(progress: readonly WorkflowEntry[], declared?: readonly WorkflowPhaseMeta[]): PhaseGroup[] {
	const { agents, phaseTitles } = collapse(progress);
	const observed = groupByPhase(agents, phaseTitles) ?? [];
	const merged = mergePhases(declared, observed);
	if (merged.length === 0 && agents.length > 0) return [summarize({ title: "Agents", agents })];
	if (agents.length > 0 && !merged.some((group) => group.totalCount > 0)) {
		return [...merged, summarize({ title: "Agents", agents })];
	}
	return merged;
}

/** Aggregate run counts from collapsed progress entries. */
export function stats(progress: readonly WorkflowEntry[], agentCount = 0): WorkflowStats {
	let seen = 0;
	let done = 0;
	let failed = 0;
	let started = 0;
	let anyLive = false;

	for (const entry of collapse(progress).agents) {
		seen++;
		if (entry.state === "done") {
			done++;
			started++;
		} else if (entry.state === "error") {
			failed++;
			started++;
		} else {
			anyLive = true;
			if (entry.startedAt !== undefined || entry.queuedAt === undefined) started++;
		}
	}

	const total = Math.max(agentCount, seen);
	return { done, failedCount: failed, running: anyLive, total, started, complete: !anyLive && seen > 0 && done + failed >= total };
}

/** Elapsed run time, excluding paused intervals. */
export function elapsedMs(task: { startTime: number; endTime?: number; totalPausedMs?: number }, now: number): number {
	return Math.max(0, (task.endTime ?? now) - task.startTime - (task.totalPausedMs ?? 0));
}

const plural = (n: number, word: string) => (n === 1 ? word : `${word}s`);

/** Format duration as `1m12s` / `9s` / `340ms`. */
export function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
	const totalSeconds = Math.round(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return minutes === 0 ? `${seconds}s` : `${minutes}m${seconds.toString().padStart(2, "0")}s`;
}

export interface WorkflowHeader {
	name: string;
	subtext: string;
	stats: string;
}

const HEADER_STATUS_SUFFIX: Record<WorkflowRunStatus, string> = {
	running: "",
	completed: " · done",
	killed: " · stopped",
	paused: " · paused",
	failed: " · failed",
};

/** One-line workflow summary header above the tree. */
export function header(
	task: {
		status: WorkflowRunStatus;
		workflowName?: string;
		summary?: string;
		description?: string;
		startTime: number;
		endTime?: number;
		totalPausedMs?: number;
	},
	meta: WorkflowMeta | undefined,
	groups: readonly PhaseGroup[],
	agentCount: number,
	now: number,
): WorkflowHeader {
	let doneAgents = 0;
	let totalAgents = 0;
	for (const group of groups) {
		doneAgents += group.doneCount;
		totalAgents += group.totalCount;
	}
	totalAgents = Math.max(agentCount, totalAgents, doneAgents);

	return {
		name: task.workflowName ?? meta?.name ?? task.summary ?? task.description ?? "workflow",
		subtext: meta?.description ?? task.description ?? task.summary ?? "",
		stats: `${doneAgents}/${totalAgents} ${plural(totalAgents, "agent")} · ${formatDuration(elapsedMs(task, now))}${HEADER_STATUS_SUFFIX[task.status]}`,
	};
}

export const DEFAULT_AGENT_CAP = 25;
export const DEFAULT_TOKEN_CAP = 1_500_000;
export const ASSUMED_TOKENS_PER_AGENT = 70_000;

export interface SizeWarning {
	axis: "agents" | "tokens" | "both";
	scheduledAgents: number;
	totalTokens: number;
	projectedTokens: number;
	agentCap: number;
	tokenCap: number;
}

/** Return a size warning when scheduled agent count or projected token spend exceeds caps. */
export function sizeWarning(input: {
	scheduledAgents: number;
	startedAgents: number;
	totalTokens: number;
	agentCap?: number;
	tokenCap?: number;
}): SizeWarning | undefined {
	const agentCap = input.agentCap ?? DEFAULT_AGENT_CAP;
	const tokenCap = input.tokenCap ?? DEFAULT_TOKEN_CAP;
	const perAgent = input.startedAgents > 0 ? input.totalTokens / input.startedAgents : ASSUMED_TOKENS_PER_AGENT;
	const projectedTokens = Math.max(input.totalTokens, Math.round(perAgent * input.scheduledAgents));

	const overAgents = input.scheduledAgents > agentCap;
	const overTokens = input.totalTokens > tokenCap || projectedTokens > tokenCap;
	if (!overAgents && !overTokens) return undefined;

	return {
		axis: overAgents && overTokens ? "both" : overAgents ? "agents" : "tokens",
		scheduledAgents: input.scheduledAgents,
		totalTokens: input.totalTokens,
		projectedTokens,
		agentCap,
		tokenCap,
	};
}

const GERUND_OVERRIDES = new Map<string, string | null>([
	["commit", "committing"],
	["submit", "submitting"],
	["format", "formatting"],
	["setup", null],
	["cleanup", null],
]);

const VOWELS = "aeiou";
const GERUND_CANDIDATE = /^[A-Za-z]{3,12}$/;

/** Render a short phase title as a gerund activity label (e.g. `Scan` → `Scanning`). */
export function gerund(word: string): string {
	if (!GERUND_CANDIDATE.test(word)) return word;
	const lower = word.toLowerCase();

	const override = GERUND_OVERRIDES.get(lower);
	if (override !== undefined) return override === null ? word : word[0] + override.slice(1);
	if (lower.endsWith("ing")) return word;
	if (lower.endsWith("ie")) return `${word.slice(0, -2)}ying`;
	if (lower.endsWith("e") && !lower.endsWith("ee") && !lower.endsWith("ye")) return `${word.slice(0, -1)}ing`;

	const last = lower.at(-1) ?? "";
	if (
		lower.length <= 4 &&
		!VOWELS.includes(lower.at(-3) ?? "") &&
		VOWELS.includes(lower.at(-2) ?? "") &&
		!VOWELS.includes(last) &&
		!"wxy".includes(last)
	) {
		return `${word}${last}ing`;
	}
	return `${word}ing`;
}

const FOOTER_TITLE_WIDTH = 16;
const truncate = (text: string, width: number) => (text.length <= width ? text : `${text.slice(0, Math.max(1, width - 1))}…`);

/** Footer label for currently active workflow phase(s). */
export function footerPhaseLabel(input: { titles: readonly string[]; positionStart: number; totalPhases: number }): string {
	const titles = input.titles.map(gerund);
	if (titles.length === 0) return "";
	if (titles.length === 1) return `${truncate(titles[0], FOOTER_TITLE_WIDTH)} (${input.positionStart}/${input.totalPhases})`;
	return titles.map((t) => truncate(t, FOOTER_TITLE_WIDTH)).join(" & ");
}
