import { realpathSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type {
	ProposeOnlyPolicy,
	ProposeOnlyPolicyStore,
	StructuredUiBridge,
	StructuredUiRequestFn,
} from "../../../host-context.ts";
import { type PlanTask, parsePlanTasks } from "./artifacts.ts";
import {
	type CheckResult,
	clipText,
	collapseSpace,
	errorMessage,
	INLINE_TEXT_LIMIT,
	type IntegrateResult,
	isFinishedStatus,
	lockAgeSeconds,
	readTextOrEmpty,
	type StepResult,
	sanitizeInline,
	shortSha12,
} from "./config.ts";
import type { LockInfo, RunState, RunStore } from "./journal.ts";

export type { ProposeOnlyPolicy };

// ---------------------------------------------------------------------------
// Propose-Only Policy Helpers

export const PROPOSE_ONLY_DELIVER_BLOCKED_MESSAGE =
	"Blocked by propose-only policy: delivery waits for the user; leave the verified Herder run parked and report it as a proposal.";

export const PROPOSE_ONLY_NOTE =
	'A propose-only policy is in effect for this repository: follow the skill\'s Propose-only rules. Ask the user nothing (write your assumptions into goal.md or record them with herder { action: "plan", decision }), and never call herder { action: "deliver" }: leave verified runs parked for user review.';

const real = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

const wellFormedPolicy = (policy: unknown): policy is ProposeOnlyPolicy => {
	const v = policy as Partial<ProposeOnlyPolicy> | null;
	return typeof v === "object" && v !== null && [v.id, v.text, v.since].every((f) => typeof f === "string" && f.length > 0);
};

export function proposeOnlyPolicyFor(
	commonDir: string,
	proposeOnly?: ProposeOnlyPolicyStore,
): ProposeOnlyPolicy | undefined {
	if (!proposeOnly?.hasActive()) return undefined;
	const target = real(commonDir);
	let globalFallback: ProposeOnlyPolicy | undefined;
	for (const policy of proposeOnly.policies.values()) {
		if (!wellFormedPolicy(policy)) continue;
		if (policy.commonDir) {
			if (real(policy.commonDir) === target) return policy;
		} else if (!globalFallback) {
			globalFallback = policy;
		}
	}
	return globalFallback;
}

export function sincePolicy(policy: ProposeOnlyPolicy, iso: string | undefined): boolean {
	const at = iso === undefined ? Number.NaN : Date.parse(iso);
	const since = Date.parse(policy.since);
	return Number.isFinite(at) && Number.isFinite(since) && at >= since;
}

export function blockedCheckCommand(
	command: string,
	cwd: string,
	policy?: ProposeOnlyPolicy,
	proposeOnly?: ProposeOnlyPolicyStore,
): string | undefined {
	if (policy !== undefined) {
		if (typeof policy.checkCommand !== "function") return undefined;
		try {
			const reason = policy.checkCommand(command, cwd);
			return typeof reason === "string" && reason.length > 0 ? reason : undefined;
		} catch (error) {
			return `Blocked by propose-only policy: command guard failed (${errorMessage(error)})`;
		}
	}
	return proposeOnly?.checkCommand(command, cwd);
}

// ---------------------------------------------------------------------------
// Headless Review & Confirmation Dialogs (`herder_review`)

export type Answer = boolean | undefined;
export type GoalChoice = "approve" | "reject" | "reject_note";
export type GoalReviewOutcome = { choice: "approve" | "reject"; note?: string } | undefined;

export interface HerderReviewPayload {
	variant: "confirm" | "delivery" | "goal";
	title: string;
	body?: string;
	summary?: string;
	goalMarkdown?: string;
	footerNote?: string;
}

const boolToken = (value: unknown): Answer =>
	typeof value === "boolean"
		? value
		: value === "approve" || value === "yes"
			? true
			: value === "reject" || value === "no"
				? false
				: undefined;

function normalizeBooleanAnswer(raw: unknown): Answer {
	const direct = boolToken(raw);
	if (direct !== undefined) return direct;
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as { approved?: unknown; confirmed?: unknown; decision?: unknown; choice?: unknown; action?: unknown };
	return typeof r.approved === "boolean"
		? r.approved
		: typeof r.confirmed === "boolean"
			? r.confirmed
			: boolToken(r.decision ?? r.choice ?? r.action);
}

function normalizeGoalChoice(raw: unknown): { choice: GoalChoice; note?: string } | undefined {
	if (raw === true || raw === "approve") return { choice: "approve" };
	if (raw === false || raw === "reject") return { choice: "reject" };
	if (raw === "reject_note") return { choice: "reject_note" };
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as { decision?: unknown; choice?: unknown; action?: unknown; approved?: unknown; note?: unknown };
	const note = typeof r.note === "string" ? { note: r.note } : {};
	const token = r.decision ?? r.choice ?? r.action;
	if (token === "approve" || r.approved === true) return { choice: "approve" };
	if (token === "reject_note") return { choice: "reject_note", ...note };
	if (token === "reject" || r.approved === false) return { choice: "reject", ...note };
	return undefined;
}

async function requestHerderReview(
	payload: HerderReviewPayload,
	signal: AbortSignal | undefined,
	structuredUi?: StructuredUiBridge,
): Promise<{ handled: boolean; value?: unknown }> {
	const request = structuredUi ? structuredUi.request.bind(structuredUi) : undefined;
	if (!request) return { handled: false };
	if (signal?.aborted) return { handled: true, value: undefined };
	try {
		const value = await request("herder_review", payload, { signal });
		return { handled: true, value: signal?.aborted ? undefined : value };
	} catch {
		return { handled: true, value: undefined };
	}
}

async function confirmReview(
	ctx: ExtensionContext,
	payload: HerderReviewPayload,
	fallbackBody: string,
	signal?: AbortSignal,
	structuredUi?: StructuredUiBridge,
): Promise<Answer> {
	if (signal?.aborted) return undefined;
	const structured = await requestHerderReview(payload, signal, structuredUi);
	return structured.handled ? normalizeBooleanAnswer(structured.value) : ctx.ui.confirm(payload.title, fallbackBody, { signal });
}

export const confirmLong = (
	ctx: ExtensionContext,
	title: string,
	body: string,
	signal?: AbortSignal,
	structuredUi?: StructuredUiBridge,
): Promise<Answer> => confirmReview(ctx, { variant: "confirm", title, body }, body, signal, structuredUi);

export const confirmDelivery = (
	ctx: ExtensionContext,
	title: string,
	summary: string,
	signal?: AbortSignal,
	structuredUi?: StructuredUiBridge,
): Promise<Answer> => confirmReview(ctx, { variant: "delivery", title, summary }, summary, signal, structuredUi);

const rejectWith = (note?: string): GoalReviewOutcome => {
	const trimmed = note?.trim();
	return trimmed ? { choice: "reject", note: trimmed } : { choice: "reject" };
};

export async function reviewGoal(
	ctx: ExtensionContext,
	title: string,
	goalMarkdown: string,
	footerNote = "The goal is frozen once approved.",
	signal?: AbortSignal,
	structuredUi?: StructuredUiBridge,
): Promise<GoalReviewOutcome> {
	if (signal?.aborted) return undefined;
	const structured = await requestHerderReview({ variant: "goal", title, goalMarkdown, footerNote }, signal, structuredUi);
	if (structured.handled) {
		const normalized = normalizeGoalChoice(structured.value);
		if (!normalized) return undefined;
		if (normalized.choice === "approve") return { choice: "approve" };
		if (normalized.choice === "reject" || normalized.note !== undefined) return rejectWith(normalized.note);
		const rawNote =
			typeof ctx.ui.input === "function"
				? await ctx.ui.input("What should change in goal.md?", "a note for the agent", { signal })
				: undefined;
		return signal?.aborted ? undefined : rejectWith(rawNote);
	}
	const body = footerNote ? `${goalMarkdown.trim()}\n\n${footerNote}` : goalMarkdown.trim();
	const confirmed = await ctx.ui.confirm(title, body, { signal });
	return signal?.aborted ? undefined : { choice: confirmed ? "approve" : "reject" };
}

// ---------------------------------------------------------------------------
// Audit Findings Picker (`findings_picker`)

const optionalString = (description: string) => Type.Optional(Type.String({ description }));

export const FindingSchema = Type.Object({
	id: Type.String({ minLength: 1, pattern: "^\\S+$", description: 'The finding\'s number in the table you posted, e.g. "1"' }),
	title: Type.String({ description: 'Short imperative title, e.g. "Delete the unused v1 plan parser"' }),
	kind: optionalString("Category, e.g. deletion, duplicate, abstraction, compat"),
	effort: optionalString("Effort, e.g. S, M, L"),
	risk: optionalString("Risk, e.g. low, med, high"),
	confidence: optionalString("Confidence, e.g. HIGH, MED, LOW"),
	summary: Type.String({ description: "The 2-3 sentence plain-language explanation from the table" }),
	evidence: optionalString("file:line anchors"),
	recommended: Type.Optional(Type.Boolean({ description: "Preselect this finding; Enter alone accepts the recommended set" })),
	dependsOn: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { description: "Ids of findings this one needs; selecting it selects them too" }),
	),
});

export type Finding = Static<typeof FindingSchema>;

export interface PickDetails {
	selected: string[];
	note?: string;
	cancelled: boolean;
	via: "picker" | "editor" | "propose-only";
	policy?: string;
}

export interface PickState {
	title: string;
	findings: readonly Finding[];
	selected: Set<string>;
	note?: string;
	cursor: number;
	offset: number;
}

export interface FindingsPickerPayload {
	title: string;
	findings: readonly Finding[];
	recommendedIds: string[];
}

export const VISIBLE_ROWS = 12;

export function validateFindings(findings: readonly Finding[]): void {
	const ids = new Set<string>();
	for (const { id } of findings) {
		if (!/^\S+$/.test(id)) throw new Error(`Finding id "${id}" must be a single word without spaces (its table number).`);
		if (ids.has(id)) throw new Error(`Duplicate finding id "${id}"; every finding needs a unique id (its table number).`);
		ids.add(id);
	}
	for (const { id, dependsOn = [] } of findings) {
		for (const dep of dependsOn) {
			if (dep === id) throw new Error(`Finding ${id} depends on itself.`);
			if (!ids.has(dep)) throw new Error(`Finding ${id} depends on unknown finding ${dep}.`);
		}
	}
}

export function closure(findings: readonly Finding[], id: string, direction: "needs" | "neededBy"): Set<string> {
	const next = (current: string) =>
		direction === "needs"
			? (findings.find((f) => f.id === current)?.dependsOn ?? [])
			: findings.filter((f) => f.dependsOn?.includes(current)).map((f) => f.id);
	const seen = new Set<string>([id]);
	const queue = [id];
	while (queue.length) {
		for (const other of next(queue.shift()!)) {
			if (!seen.has(other)) {
				seen.add(other);
				queue.push(other);
			}
		}
	}
	return seen;
}

const ordered = (findings: readonly Finding[], ids: ReadonlySet<string>) => findings.map((f) => f.id).filter((id) => ids.has(id));

function expandNeeded(findings: readonly Finding[], ids: Iterable<unknown>): Set<string> {
	const known = new Set(findings.map((f) => f.id));
	const selected = new Set<string>();
	for (const id of ids) {
		if (typeof id === "string" && known.has(id)) {
			for (const dep of closure(findings, id, "needs")) selected.add(dep);
		}
	}
	return selected;
}

export const recommendedSet = (findings: readonly Finding[]): Set<string> =>
	expandNeeded(
		findings,
		findings.filter((f) => f.recommended).map((f) => f.id),
	);

export function toggle(
	findings: readonly Finding[],
	selected: ReadonlySet<string>,
	id: string,
): { selected: Set<string>; added: string[]; removed: string[] } {
	const next = new Set(selected);
	const checking = !selected.has(id);
	for (const other of closure(findings, id, checking ? "needs" : "neededBy")) {
		if (checking) next.add(other);
		else next.delete(other);
	}
	const diff = (from: ReadonlySet<string>, to: ReadonlySet<string>) =>
		ordered(findings, to).filter((other) => other !== id && !from.has(other));
	return { selected: next, added: diff(selected, next), removed: diff(next, selected) };
}

export const initialState = (title: string, findings: readonly Finding[]): PickState => ({
	title,
	findings,
	selected: recommendedSet(findings),
	cursor: 0,
	offset: 0,
});

export function renderChecklist(title: string, findings: readonly Finding[], selected: ReadonlySet<string>, note?: string): string {
	const row = (f: Finding) => {
		const needs = f.dependsOn?.length ? ` (needs ${f.dependsOn.map(collapseSpace).join(", ")})` : "";
		const cells = [f.kind, f.effort, f.risk, f.confidence]
			.map((c) => c && collapseSpace(c))
			.filter(Boolean)
			.join(" · ");
		return `[${selected.has(f.id) ? "x" : " "}] ${collapseSpace(f.id)}  ${collapseSpace(f.title)}${needs}${cells ? ` — ${cells}` : ""}`;
	};
	return [
		`# ${collapseSpace(title)}`,
		'# Mark the findings to resolve with [x]; leave [ ] to skip. A line starting with "note:" adds a note.',
		...findings.map(row),
		`note:${note ? ` ${collapseSpace(note)}` : ""}`,
	].join("\n");
}

export function parseChecklist(text: string, findings: readonly Finding[]): { selected: string[]; note?: string } {
	const checked: string[] = [];
	const notes: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const row = /^\s*\[([ xX])\]\s*(\S+)/.exec(line);
		if (row && row[1] !== " ") checked.push(row[2]!);
		const note = /^\s*note:(.*)$/i.exec(line)?.[1]?.trim();
		if (note) notes.push(note);
	}
	return {
		selected: ordered(findings, expandNeeded(findings, checked)),
		...(notes.length ? { note: notes.join(" ") } : {}),
	};
}

export function pickResult(total: number, details: PickDetails) {
	const summary = details.cancelled
		? "The user cancelled the selection; start no run."
		: details.selected.length
			? `Selected ${details.selected.length} of ${total}: ${details.selected.map((id) => `#${id}`).join(", ")}.`
			: `Selected none of ${total}; start no run.`;
	const note = !details.cancelled && details.note ? `\nNote: ${details.note}` : "";
	const prefix =
		details.via === "propose-only"
			? "Propose-only policy selected the recommended findings and their dependencies, without asking. "
			: "";
	return { content: [{ type: "text" as const, text: prefix + summary + note }], details };
}

function unlessAborted<T>(promise: Promise<T | undefined>, signal: AbortSignal | undefined): Promise<T | undefined> {
	if (!signal) return promise;
	let onAbort = () => {};
	const aborted = new Promise<undefined>((resolvePromise) => {
		onAbort = () => resolvePromise(undefined);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
	return Promise.race([promise, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

const cancelledPick = (via: "picker" | "editor" = "picker"): PickDetails => ({ selected: [], cancelled: true, via });

function normalizeStructuredPickResponse(raw: unknown, findings: readonly Finding[]): PickDetails {
	if (!raw || typeof raw !== "object") return cancelledPick();
	const r = raw as { cancelled?: unknown; selected?: unknown; selectedIds?: unknown; note?: unknown };
	const rawSelected =
		r.cancelled === true ? undefined : Array.isArray(r.selected) ? r.selected : Array.isArray(r.selectedIds) ? r.selectedIds : undefined;
	if (!rawSelected) return cancelledPick();
	const note = typeof r.note === "string" && r.note.trim() ? r.note.trim() : undefined;
	return {
		selected: ordered(findings, expandNeeded(findings, rawSelected)),
		...(note ? { note } : {}),
		cancelled: false,
		via: "picker",
	};
}

async function pickViaStructuredUi(
	request: StructuredUiRequestFn,
	title: string,
	findings: readonly Finding[],
	signal: AbortSignal | undefined,
): Promise<PickDetails> {
	if (signal?.aborted) return cancelledPick();
	try {
		const payload: FindingsPickerPayload = {
			title,
			findings,
			recommendedIds: ordered(findings, recommendedSet(findings)),
		};
		const response = await request("findings_picker", payload, { signal });
		return signal?.aborted ? cancelledPick() : normalizeStructuredPickResponse(response, findings);
	} catch {
		return cancelledPick();
	}
}

async function pickInEditor(
	ctx: ExtensionContext,
	title: string,
	findings: readonly Finding[],
	signal: AbortSignal | undefined,
): Promise<PickDetails> {
	const edited = signal?.aborted
		? undefined
		: await unlessAborted(ctx.ui.editor(title, renderChecklist(title, findings, recommendedSet(findings))), signal);
	return edited === undefined || signal?.aborted
		? cancelledPick("editor")
		: { ...parseChecklist(edited, findings), cancelled: false, via: "editor" };
}

export async function pickFindings(
	ctx: ExtensionContext,
	title: string,
	findings: readonly Finding[],
	options: { signal?: AbortSignal; proposeOnly?: ProposeOnlyPolicy; structuredUi?: StructuredUiBridge } = {},
): Promise<PickDetails> {
	validateFindings(findings);
	if (options.proposeOnly) {
		return {
			selected: ordered(findings, recommendedSet(findings)),
			cancelled: false,
			via: "propose-only",
			policy: options.proposeOnly.id,
		};
	}
	const structuredRequest = options.structuredUi ? options.structuredUi.request.bind(options.structuredUi) : undefined;
	if (structuredRequest) {
		return pickViaStructuredUi(structuredRequest, title, findings, options.signal);
	}
	if (ctx.hasUI) {
		return pickInEditor(ctx, title, findings, options.signal);
	}
	throw new Error("herder findings requires an interactive session; ask the user in chat which findings to resolve.");
}

// ---------------------------------------------------------------------------
// Formatting & Run Status Presentation

export interface RunEntry {
	runId: string;
	state: RunState;
}

export const isFinished = (state: RunState): boolean => isFinishedStatus(state.status);

const verifiedAtHead = (state: RunState, verdict: "met" | "blocked"): boolean =>
	state.goal !== undefined &&
	!isFinished(state) &&
	!state.deliveryStarted &&
	!state.delivery &&
	state.verification?.verdict === verdict &&
	state.verification.head === state.integrationHead;

export const isParked = (state: RunState): boolean => verifiedAtHead(state, "met");
export const isBlocked = (state: RunState): boolean => verifiedAtHead(state, "blocked");
export const statusPart = (text: string, max = 48): string => sanitizeInline(text, max);
export const planTasks = (run: RunStore): PlanTask[] => parsePlanTasks(readTextOrEmpty(run.paths.plan));

export function taskCounts(state: RunState, tasks: readonly PlanTask[]): { done: number; total: number } {
	const ids = new Set([...tasks.map((t) => t.id), ...state.tasks.keys()]);
	return { done: [...ids].filter((id) => state.tasks.get(id)?.status === "integrated").length, total: ids.size };
}

const titled = ({ runId, state }: RunEntry) => `${runId}${state.title ? ` ${clipText(state.title, 80)}` : ""}`;

export function parkedLines(runs: readonly RunEntry[]): string[] {
	const parked = runs.filter((run) => isParked(run.state));
	return parked.length
		? [
				`Parked runs (verified, waiting for delivery): ${parked.length}`,
				...parked.map(
					(run) =>
						`  ${titled(run)} — verified met at ${shortSha12(run.state.verification!.head)}; deliver with /herder deliver ${run.runId}`,
				),
			]
		: [];
}

export function otherUnfinishedLines(
	runs: readonly RunEntry[],
	currentRunId: string,
	lockOf: (runId: string) => LockInfo | null,
	sessionId: string,
): string[] {
	const others = runs.filter((run) => run.runId !== currentRunId && !isParked(run.state));
	return others.length
		? [
				`Other unfinished runs: ${others.length}`,
				...others.map((run) => {
					const lock = lockOf(run.runId);
					const holder = !lock
						? `unlocked; continue with /herder resume ${run.runId}`
						: lock.sessionId === sessionId
							? "locked by this session"
							: `locked by session ${lock.sessionId}`;
					return `  ${titled(run)} — ${run.state.status} (${holder})`;
				}),
			]
		: [];
}

export const severalRunsText = (runs: readonly RunEntry[]): string =>
	[
		`${runs.length} Herder runs are unfinished in this repository and this session holds none of them; name one:`,
		...runs.map(
			(run) =>
				`  ${titled(run)} — ${isParked(run.state) ? "parked (verified met, waiting for delivery)" : `not parked (${run.state.status})`}`,
		),
		'Continue one with /herder resume <runId>, or deliver a parked one with /herder deliver <runId> (herder { action: "deliver", runId }).',
	].join("\n");

export function describeRun(
	run: RunStore,
	state: RunState,
	tasks: readonly PlanTask[],
	options: { lock: LockInfo | null; sessionId: string; launch?: number; now: Date },
): string {
	const { lock } = options;
	const holder = !lock
		? "none"
		: lock.sessionId === options.sessionId
			? "this session"
			: `session ${lock.sessionId} (pid ${lock.pid} on ${lock.host}, heartbeat ${lockAgeSeconds(lock.heartbeatAt, options.now, true)}s ago)`;
	const { done, total } = taskCounts(state, tasks);
	const byId = new Map(tasks.map((t) => [t.id, t.text]));
	const latest = [...state.launches.values()].at(-1);
	const lines = [
		`Herder run ${run.runId}: ${state.title ?? ""}`.trimEnd(),
		`Status: ${state.status}${state.goal ? "" : " (goal not approved)"}; base ${shortSha12(state.base)}, integration head ${shortSha12(state.integrationHead)}`,
		`Tasks: ${total ? `${done}/${total} integrated` : "none planned"}`,
		...[...new Set([...byId.keys(), ...state.tasks.keys()])].map(
			(id) => `  ${id} ${state.tasks.get(id)?.status ?? "pending"}${byId.has(id) ? ` — ${clipText(byId.get(id)!, 80)}` : ""}`,
		),
		`Launches: ${state.launches.size}${latest ? `; latest ${latest.launch} ${options.launch === latest.launch ? "running" : latest.settled ? `${latest.settled.status} (reused ${latest.settled.reused}, changed ${latest.settled.changed}, new ${latest.settled.new})` : "did not settle"}` : ""}`,
		`Verification: ${state.verification ? `${state.verification.verdict} at ${shortSha12(state.verification.head)}${state.verification.head === state.integrationHead ? "" : " (head moved since)"}` : "not run"}`,
	];
	if (state.delivery) lines.push(`Delivery: ${state.delivery.mode} to ${state.delivery.target} at ${shortSha12(state.delivery.tip)}`);
	if (state.finished) lines.push(`Finished: ${state.finished.status} — ${state.finished.reason}`);
	if (state.decisions.length) lines.push(`Decisions: ${state.decisions.length}`);
	lines.push(`Lock: ${holder}`, `Directory: ${run.paths.dir}`);
	return lines.join("\n");
}

export function runDetails(run: RunStore, state: RunState, tasks: readonly PlanTask[]) {
	return {
		runId: run.runId,
		title: state.title,
		status: state.status,
		goalApproved: state.goal !== undefined,
		base: state.base,
		integrationHead: state.integrationHead,
		...taskCounts(state, tasks),
		launches: [...state.launches.values()].map((r) => ({ launch: r.launch, status: r.settled?.status ?? "unsettled" })),
		verdict: state.verification?.verdict,
		dir: run.paths.dir,
	};
}

const indent = (text: string) =>
	text
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");

export function describeChecks(checks: readonly CheckResult[]): string {
	if (!checks.length) return "No checks ran.";
	return checks
		.map((c) => {
			const outcome = c.passed ? "passed" : c.timedOut ? "timed out" : `failed (exit ${c.exitCode})`;
			return `- ${c.id} ${outcome} at ${shortSha12(c.commit)} in ${Math.round(c.durationMs / 100) / 10}s (log ${c.logRef})${c.passed || !c.tail ? "" : `\n${indent(c.tail)}`}`;
		})
		.join("\n");
}

export function describeStep(result: StepResult): string {
	const lines = [
		`Step ${result.key}: ${result.status}${result.reused ? " (reused)" : ""}${result.commit ? `, commit ${result.commit}` : ""}`,
	];
	if (result.error) lines.push(`Error (${result.error.class}): ${result.error.message}`);
	if (result.checks?.length) lines.push("Gates:", describeChecks(result.checks));
	if (result.data !== undefined) lines.push(`Data: ${JSON.stringify(result.data)}`);
	if (result.text) {
		lines.push(
			`Text:\n${result.text.length > INLINE_TEXT_LIMIT ? `${result.text.slice(0, INLINE_TEXT_LIMIT)}\n[truncated]` : result.text}`,
		);
	}
	return lines.join("\n");
}

export function describeIntegration(result: IntegrateResult): string {
	const lines = [`Integration: ${result.status}${result.head ? `, head ${result.head}` : ""}`];
	if (result.conflicts?.length) lines.push(`Conflicts: ${result.conflicts.join(", ")}`);
	if (result.checks?.length) lines.push("Checks:", describeChecks(result.checks));
	return lines.join("\n");
}

export function describeVerification(outcome: {
	verdict: string;
	head: string;
	checks: readonly CheckResult[];
	criteria: ReadonlyArray<{ id: string; status: string; evidence: string }>;
	gaps: ReadonlyArray<{ kind: string; criteria: readonly string[]; text: string }>;
	verifierRan: boolean;
	reason?: string;
}): string {
	const lines = [
		`Verdict: ${outcome.verdict} at ${shortSha12(outcome.head)}${outcome.verifierRan ? " (verifier ran)" : ""}${outcome.reason ? ` — ${outcome.reason}` : ""}`,
		"Checks:",
		describeChecks(outcome.checks),
	];
	if (outcome.criteria.length) lines.push("Criteria:", ...outcome.criteria.map((c) => `- ${c.id} ${c.status}: ${c.evidence}`));
	if (outcome.gaps.length) {
		lines.push("Gaps (appended to plan.md):", ...outcome.gaps.map((g) => `- ${g.kind} [${g.criteria.join(", ")}]: ${g.text}`));
	}
	return lines.join("\n");
}

export function describeDelivery(outcome: {
	status: "delivered" | "refused" | "cancelled";
	reason?: string;
	mode: string;
	target?: string;
	tip?: string;
	commits?: readonly string[];
	rebasedOnto?: string;
	curated?: boolean;
	curation?: string;
	conflicts?: readonly string[];
	checks?: readonly CheckResult[];
}): string {
	const lines =
		outcome.status !== "delivered"
			? [`Delivery (${outcome.mode}) ${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ""}.`]
			: [
					`Delivered (${outcome.mode}) to ${outcome.target ?? "?"} at ${shortSha12(outcome.tip)}${outcome.commits ? `, ${outcome.commits.length} commit(s)` : ""}${outcome.curated ? ", curated" : ""}.`,
				];
	if (outcome.curation) lines.push(`Kept the original series (${outcome.curation}).`);
	if (outcome.conflicts?.length) lines.push(`Conflicting paths: ${outcome.conflicts.join(", ")}`);
	if (outcome.status === "delivered" && outcome.rebasedOnto) {
		lines.push(`Replayed onto ${shortSha12(outcome.rebasedOnto)}; checks at the new tip:`, describeChecks(outcome.checks ?? []));
	}
	return lines.join("\n");
}
