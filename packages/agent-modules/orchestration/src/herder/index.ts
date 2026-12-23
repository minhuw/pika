import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getAgentDir,
	type ModelRuntime,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isOrchestrationWorkerActive, type OrchestrationHerderStopScope } from "../../../orchestration-contract.ts";
import { resolveHostAgentDir } from "../../../host-context.ts";
import type { OrchestrationKernel } from "../kernel.ts";
import { omitBlankOptionals } from "../optional-args.ts";
import { loadRoles, resolveRole } from "../roles.ts";
import { HERDER_LAUNCH_MESSAGE_TYPE, HERDER_RUN_EVENT, type OrchestrationHerderRun, type OrchestrationHerderStep } from "../types.ts";
import { openVcs, repositoryName, savedProjectName, type Vcs } from "../vcs.ts";
import { releaseRunPoolWorktrees, worktreePath } from "../worktree.ts";
import { appendConvergence, GoalError, goalDraft, hashGoal, type PlanTask, parseDuration, parseGoal, parsePlanTasks, splitTableRow } from "./artifacts.ts";
import { killAllChecks, runCheck, runChecks, runChecksInWorktree, summarizeOutput } from "./checks.ts";
import {
	baseRef,
	cleanupWarning,
	clipText,
	collapseSpace,
	combineSignals,
	type DeliveryMode,
	errorMessage,
	FOLLOWUP_RESULT_LIMIT,
	failedCheckIds,
	gateFailedError,
	type GoalApprovedEvent,
	HERDER_VERSION,
	integrationKey,
	integrationRef,
	isRunId,
	type JournalInput,
	LIMITS,
	LOCK_HEARTBEAT_MS,
	LOCK_STALE_MS,
	lockAgeSeconds,
	MAX_CLARIFYING_QUESTIONS,
	newRunId,
	RUN_EVENT_DEBOUNCE_MS,
	raceTimeout,
	readTextOrEmpty,
	refPrefix,
	requireIntegrationHead,
	resolveCheckSpecs,
	runPaths,
	STATUS_KEY,
	sha256Hex,
	shortSha12,
	stepFingerprint,
	stepId,
	stepKey,
	stepRef,
	VERIFIER_DIFF_LINES,
} from "./config.ts";
import {
	acceptCuration,
	cleanupRun,
	computeVerdict,
	createHerderStepExecutor,
	createIntegrator,
	type DeliveryOutcome,
	type DeliveryRequest,
	deliver,
	type HerderDagOutcome,
	type HerderDagStep,
	type HerderStepUpdate,
	type IntegrationCandidate,
	runHerderDag,
	VERIFIER_SCHEMA,
	validateDag,
	verifierNeeded,
	verifyRun,
} from "./engine.ts";
import {
	foremanStepGuidance,
	isForemanActive,
	type PendingForemanReview,
	type PendingReviewInfo,
	pendingReviewInfo,
	pendingReviewLines,
	requireReviewSummary,
} from "./foreman-review.ts";
import { createForemanWorkerSelector } from "./foreman-workers.ts";
import {
	acquireLock,
	activeRun,
	createRun,
	findGateFailedCommit,
	fold,
	isStale,
	Journal,
	listRuns,
	openRun,
	type RunLock,
	type RunState,
	type RunStore,
	readLock,
	unfinishedRuns,
	writeAtomic,
} from "./journal.ts";
import {
	blockedCheckCommand,
	closure,
	confirmDelivery,
	confirmLong,
	describeChecks,
	describeDelivery,
	describeIntegration,
	describeRun,
	describeVerification,
	type Finding,
	FindingSchema,
	isBlocked,
	isFinished,
	isParked,
	otherUnfinishedLines,
	parkedLines,
	parseChecklist,
	pickFindings,
	pickResult,
	planTasks,
	type RunEntry,
	recommendedSet,
	PROPOSE_ONLY_DELIVER_BLOCKED_MESSAGE,
	PROPOSE_ONLY_NOTE,
	type ProposeOnlyPolicy,
	proposeOnlyPolicyFor,
	renderChecklist,
	reviewGoal,
	runDetails,
	severalRunsText,
	sincePolicy,
	statusPart,
	taskCounts,
	toggle,
	validateFindings,
} from "./ui.ts";

// ---------------------------------------------------------------------------
// Public Re-Exports

export {
	acceptCuration,
	acquireLock,
	activeRun,
	appendConvergence,
	baseRef,
	blockedCheckCommand,
	cleanupRun,
	closure,
	computeVerdict,
	confirmDelivery,
	confirmLong,
	createHerderStepExecutor,
	createIntegrator,
	createRun,
	deliver,
	fold,
	GoalError,
	goalDraft,
	HERDER_LAUNCH_MESSAGE_TYPE,
	HERDER_RUN_EVENT,
	HERDER_VERSION,
	hashGoal,
	integrationKey,
	integrationRef,
	isRunId,
	isStale,
	Journal,
	killAllChecks,
	LIMITS,
	listRuns,
	newRunId,
	openRun,
	parseChecklist,
	parseDuration,
	parseGoal,
	parsePlanTasks,
	pickFindings,
	readLock,
	PROPOSE_ONLY_DELIVER_BLOCKED_MESSAGE,
	PROPOSE_ONLY_NOTE,
	proposeOnlyPolicyFor,
	recommendedSet,
	refPrefix,
	renderChecklist,
	reviewGoal,
	runCheck,
	runChecks,
	runChecksInWorktree,
	runHerderDag,
	runPaths,
	sincePolicy,
	splitTableRow,
	stepFingerprint,
	stepId,
	stepKey,
	stepRef,
	summarizeOutput,
	toggle,
	unfinishedRuns,
	VERIFIER_DIFF_LINES,
	VERIFIER_SCHEMA,
	validateDag,
	validateFindings,
	verifierNeeded,
	verifyRun,
	worktreePath,
};

// ---------------------------------------------------------------------------
// Prompts, Skills & Auto-Activation

const PROMPT_TYPE = "herder:prompt";
const SKILL_LOCATIONS_MESSAGE = "herder:skill-locations";
const HERDER_MENTION_RE = /\bherder(?:[-_][a-z_]+)?\b/i;
const SKILLS_DIR = fileURLToPath(new URL("../../skills/", import.meta.url));
const SKILL_PATH = join(SKILLS_DIR, "herder", "SKILL.md");
const ACTIVE_BRANCH_TYPES = new Set<string>([PROMPT_TYPE, HERDER_LAUNCH_MESSAGE_TYPE, SKILL_LOCATIONS_MESSAGE]);
const DELIVERY_MODES: readonly DeliveryMode[] = ["series", "branch", "squash", "uncommitted"];
const SUBCOMMANDS = ["status", "resume", "deliver", "abort", "clean", "help"] as const;
const CHECK_SLOT = "check";
const DEFAULT_STOP_WAIT_MS = 10_000;

export type AuditKind = "improve" | "simplify";
export interface AuditInvocation {
	args: string;
	effort?: "quick" | "standard" | "deep";
	focus?: string;
	lang?: string;
	auto: boolean;
}

const auditSkillDir = (kind: AuditKind) => join(SKILLS_DIR, kind);
const readSkillText = (path = SKILL_PATH): string =>
	readTextOrEmpty(path)
		.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
		.trim();

const skillLocationsContent = () =>
	[
		"Herder skills (read SKILL.md only when running that workflow):",
		`- herder: ${SKILL_PATH}`,
		`- herder-improve: ${join(auditSkillDir("improve"), "SKILL.md")}`,
		`- herder-simplify: ${join(auditSkillDir("simplify"), "SKILL.md")}`,
	].join("\n");

const runFilesBlock = (run: RunStore) =>
	[
		"Run files (under the repository's git directory, never in the working tree):",
		`- goal.md: ${run.paths.goal}`,
		`- plan.md: ${run.paths.plan}`,
		`- notes.md: ${run.paths.notes}`,
		`- progress.md: ${run.paths.progress} (rendered by Herder; do not edit)`,
	].join("\n");

const artifactBlock = (title: string, path: string) => `## ${title} (${path})\n\n${readTextOrEmpty(path).trim() || "(empty)"}`;

function buildStartPrompt(run: RunStore, goal: string, skill: string, asked = false, proposeOnly = false): string {
	const clarify = proposeOnly
		? "Ask the user nothing: propose-only policy is active. Settle open points from the code and write the assumptions you made into goal.md (Constraints or Out of scope)."
		: asked
			? "Ask the user only what is still open, each with a recommended answer: the conversation or audit that led to this start usually answered the clarifying questions."
			: `Then ask the user at most ${MAX_CLARIFYING_QUESTIONS} clarifying questions, only ones whose answers change the work, each with a recommended answer. Skip questions the code answers.`;
	return [
		`/herder: run ${run.runId} started for this goal:`,
		goal,
		runFilesBlock(run),
		...(proposeOnly ? [PROPOSE_ONLY_NOTE] : []),
		[
			"Next:",
			`1. Read the relevant code. ${clarify}`,
			"2. Complete goal.md (a draft skeleton is there): acceptance criteria mapped to checks, constraints, out of scope.",
			proposeOnly
				? '3. Call herder { action: "plan" } (or pass goalMarkdown). The propose-only policy approves the goal without asking; if validation fails, fix goal.md and call it again.'
				: '3. Call herder { action: "plan" } (or pass goalMarkdown). The user confirms the goal; if validation fails, fix goal.md and call it again.',
		].join("\n"),
		...(skill ? [`Herder instructions:\n\n${skill}`] : []),
	].join("\n\n");
}

function buildResumePrompt(run: RunStore, state: RunState, tasks: readonly PlanTask[], skill: string, proposeOnly = false): string {
	const latest = [...state.launches.values()].at(-1);
	const next: string[] = [];
	if (!state.goal) {
		next.push(
			proposeOnly
				? 'The goal is not approved yet: ask the user nothing (propose-only policy is active), complete goal.md with the assumptions you made, and call herder { action: "plan" }.'
				: 'The goal is not approved yet: finish clarifying, complete goal.md, and call herder { action: "plan" }.',
		);
	} else if (latest && latest.settled?.status !== "completed") {
		next.push(
			`Launch ${latest.launch} ${latest.settled ? latest.settled.status : "did not complete"}. To continue it, relaunch with herder { action: "launch", steps: [...], resume: ${latest.launch} }; finished steps and integrations are reused.`,
		);
	} else {
		next.push(
			proposeOnly
				? 'Continue from the progress below: plan the remaining tasks, launch steps with herder { action: "launch", steps: [...], verify: true }; leave the verified run parked for user review (never call herder { action: "deliver" }).'
				: 'Continue from the progress below: plan the remaining tasks, launch steps with herder { action: "launch", steps: [...], verify: true }, and deliver with herder { action: "deliver" }.',
		);
	}
	if (tasks.length === 0 && state.goal) next.push("plan.md has no task lines yet.");
	const decisions = state.decisions.map((e) => `- ${e.question} → ${e.answer}`).join("\n");
	return [
		`/herder resume: continue Herder run ${run.runId}${state.title ? `: ${state.title}` : ""}.`,
		runFilesBlock(run),
		...(proposeOnly ? [PROPOSE_ONLY_NOTE] : []),
		next.join("\n"),
		artifactBlock("goal.md", run.paths.goal),
		artifactBlock("plan.md", run.paths.plan),
		artifactBlock("progress.md", run.paths.progress),
		...(decisions ? [`## Recorded decisions\n\n${decisions}`] : []),
		...(skill ? [`Herder instructions:\n\n${skill}`] : []),
	].join("\n\n");
}

const AUDIT_PLAYBOOKS: Record<AuditKind, string> = {
	improve: "audit-playbook.md",
	simplify: "simplification-playbook.md",
};

function buildAuditPrompt(kind: AuditKind, invocation: AuditInvocation, repo: string, proposeOnly = false): string {
	const dir = auditSkillDir(kind);
	const { effort, focus, lang, auto } = invocation;
	const language =
		lang === undefined
			? "the user's conversation language (English by default)"
			: lang
				? `${lang} for the findings table, explanations, recommendation, and selection discussion`
				: proposeOnly
					? "--lang was given without a language and propose-only policy is active: use the user's conversation language (English by default)"
					: "--lang was given without a language: ask the user which language before auditing";
	const skill = readSkillText(join(dir, "SKILL.md"));
	return [
		`/herder-${kind}: audit this repository read-only, then let the user pick findings to run with Herder.`,
		[
			`Repository: ${repo}`,
			`Invocation: /herder-${kind}${invocation.args ? ` ${invocation.args}` : ""}`,
			`- effort: ${effort ?? "standard (default)"}`,
			`- focus: ${focus ?? "the whole repository"}`,
			`- language: ${language}`,
			`- auto: ${auto ? 'yes: take the recommended findings and every finding they depend on, transitively, without calling herder { action: "findings" }' : 'no: the user picks findings with herder { action: "findings", title, findings }'}`,
			`Skill directory: ${dir} (read references/${AUDIT_PLAYBOOKS[kind]} there before auditing)`,
		].join("\n"),
		...(proposeOnly ? [PROPOSE_ONLY_NOTE] : []),
		...(skill ? [`herder-${kind} instructions:\n\n${skill}`] : []),
	].join("\n\n");
}

// ---------------------------------------------------------------------------
// Command Parsers (`/herder`, `/herder-improve`, `/herder-simplify`)

const USAGE = [
	"Usage:",
	"/herder <goal>                     start a run for a goal",
	"/herder status [runId]             show the run",
	"/herder resume [runId]             continue a run in this session",
	"/herder deliver [runId] [series|branch|squash|uncommitted] [--curate]",
	"/herder abort [runId]              stop and abandon the run",
	"/herder clean [runId|--finished]   delete finished run directories (default: --finished), or a named run whose journal cannot be read",
	"A first word that names a subcommand is always that subcommand; start with -- to use it as goal text (/herder -- status page …).",
].join("\n");

export type HerderCommand =
	| { action: "help" }
	| { action: "start"; goal: string }
	| { action: "status" | "resume" | "abort"; runId?: string }
	| { action: "deliver"; runId?: string; mode: DeliveryMode; curate: boolean }
	| { action: "clean"; runId?: string };

export class UsageError extends Error {}
const usageError = (problem: string) => new UsageError(`${problem}\n\n${USAGE}`);

function parseRunIdArg(words: string[], name: string): string | undefined {
	if (words.length > 1) throw usageError(`/herder ${name} takes at most one run id.`);
	if (words[0] !== undefined && !isRunId(words[0])) throw usageError(`Not a run id: ${words[0]} (expected YYYYMMDD-HHMMSS-xxxx).`);
	return words[0];
}

export function parseCommand(args: string): HerderCommand {
	const text = args.trim();
	if (!text) return { action: "help" };
	if (text === "--" || text.startsWith("-- ")) {
		const goal = text.slice(2).trim();
		if (!goal) throw usageError("Missing goal text after --.");
		return { action: "start", goal };
	}
	const [first, ...rest] = text.split(/\s+/);
	if (!(SUBCOMMANDS as readonly string[]).includes(first!)) {
		if (first!.startsWith("-")) throw usageError(`Unknown option ${first}.`);
		return { action: "start", goal: text };
	}
	switch (first as (typeof SUBCOMMANDS)[number]) {
		case "help":
			if (rest.length) throw usageError("/herder help takes no arguments.");
			return { action: "help" };
		case "status":
		case "resume":
		case "abort":
			return { action: first as "status" | "resume" | "abort", runId: parseRunIdArg(rest, first!) };
		case "deliver": {
			let mode: DeliveryMode | undefined;
			let curate = false;
			let runId: string | undefined;
			for (const word of rest) {
				if (word === "--curate" && !curate) curate = true;
				else if ((DELIVERY_MODES as readonly string[]).includes(word) && !mode) mode = word as DeliveryMode;
				else if (isRunId(word) && !runId) runId = word;
				else throw usageError(`Unexpected deliver argument ${word}.`);
			}
			return { action: "deliver", ...(runId ? { runId } : {}), mode: mode ?? "series", curate };
		}
		case "clean":
			return rest.length === 1 && rest[0] === "--finished" ? { action: "clean" } : { action: "clean", runId: parseRunIdArg(rest, "clean") };
	}
}

const AUDIT_EFFORTS = ["quick", "standard", "deep"] as const;
const AUDIT_WORDS: Record<AuditKind, readonly string[]> = {
	improve: [
		...AUDIT_EFFORTS,
		"branch",
		"next",
		"features",
		"roadmap",
		"correctness",
		"security",
		"perf",
		"tests",
		"docs",
		"--lang",
		"--auto",
	],
	simplify: [
		...AUDIT_EFFORTS,
		"branch",
		"deletion",
		"duplication",
		"abstractions",
		"flow",
		"state",
		"dependencies",
		"compat",
		"tooling",
		"--lang",
		"--auto",
	],
};

const splitShellWords = (args: string) => [...args.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);

export function parseAudit(args: string): AuditInvocation {
	const invocation: AuditInvocation = { args: args.trim(), auto: false };
	const focus: string[] = [];
	const list = splitShellWords(args);
	for (let i = 0; i < list.length; i++) {
		const word = list[i]!;
		if ((AUDIT_EFFORTS as readonly string[]).includes(word) && !invocation.effort) {
			invocation.effort = word as AuditInvocation["effort"];
		} else if (word === "--auto") {
			invocation.auto = true;
		} else if (word === "--lang") {
			invocation.lang = list[i + 1]?.startsWith("--") ? "" : (list[++i] ?? "");
		} else if (word.startsWith("--lang=")) {
			invocation.lang = word.slice(7);
		} else {
			focus.push(word);
		}
	}
	if (focus.length) invocation.focus = focus.join(" ");
	return invocation;
}

function completeWords(prefix: string, optionsFor: (prior: string[]) => readonly string[]) {
	const typed = prefix.trimStart().split(/\s+/);
	const last = typed.pop() ?? "";
	const options = optionsFor(typed);
	if (options.includes(last)) return null;
	const items = options.filter((item) => item.startsWith(last) && !typed.includes(item));
	return items.length ? items.map((item) => ({ value: [...typed, item].join(" "), label: item })) : null;
}

// ---------------------------------------------------------------------------
// Unified `herder` Tool Parameters

const str = (description?: string) => Type.String(description ? { minLength: 1, description } : { minLength: 1 });
const optStr = (description?: string) => Type.Optional(str(description));
const optBool = (description?: string) => Type.Optional(Type.Boolean(description ? { description } : {}));
const optInt = (description?: string) => Type.Optional(Type.Integer(description ? { minimum: 1, description } : { minimum: 1 }));
const RUN_ID_PATTERN = "^\\d{8}-\\d{6}-[0-9a-f]{4}$";
const optRunId = (description: string) => Type.Optional(Type.String({ pattern: RUN_ID_PATTERN, description }));
const optCheckIds = (description: string) => Type.Optional(Type.Array(str(), { description }));

const DagStepSchema = Type.Object({
	id: str("Unique stable step ID within this launch (e.g. impl-T1, probe-T1)"),
	prompt: str("Self-contained task prompt for the worker"),
	role: optStr("Worker role name (default worker)"),
	label: optStr("Short display label"),
	phase: optStr("Optional phase label"),
	task: optStr("Plan task ID (e.g. T1)"),
	write: optBool("Override role's write mode (read-only roles cannot be made writable)"),
	base: optStr("Optional base commit-ish (defaults to integration head or single dependency commit)"),
	dependsOn: Type.Optional(Type.Array(str(), { description: "Step IDs in this DAG that must succeed before this step starts" })),
	gate: Type.Optional(Type.Union([str(), Type.Array(str())], { description: "goal.md check ID(s) run in the step's worktree" })),
	schema: Type.Optional(Type.Object({}, { additionalProperties: true, description: "JSON Schema for structured output" })),
	fresh: optBool("Bypass cached step result and run again"),
	timeoutMs: optInt("Per-step timeout in ms"),
	stallMs: optInt("Per-step stall timeout in ms"),
	effort: Type.Optional(
		Type.Union(
			[
				Type.Literal("off"),
				Type.Literal("minimal"),
				Type.Literal("low"),
				Type.Literal("medium"),
				Type.Literal("high"),
				Type.Literal("xhigh"),
				Type.Literal("max"),
			],
			{ description: "Thinking level override" },
		),
	),
	integrate: optBool("For writing steps, integrate onto integration head after passing gates (default true)"),
	message: optStr("Commit message when integrating this step"),
	integrateChecks: optCheckIds("Check IDs to run during integration (default: checks marked integrate: yes)"),
	resolveConflict: optBool("On integration conflict, run a resolver step and retry integration"),
	maxFixAttempts: Type.Optional(Type.Integer({ minimum: 0, description: "Max automatic fix attempts on gate_failed (default 0)" })),
});

export const HerderToolParameters = Type.Object({
	action: Type.Union([
		Type.Literal("start"),
		Type.Literal("plan"),
		Type.Literal("launch"),
		Type.Literal("integrate"),
		Type.Literal("review"),
		Type.Literal("status"),
		Type.Literal("deliver"),
		Type.Literal("abort"),
		Type.Literal("findings"),
	]),
	runId: optRunId("Target run ID (defaults to active/held run)"),
	// start
	goal: optStr("start: goal text; first line becomes the run title"),
	// plan
	goalMarkdown: optStr("plan: optional full goal.md markdown to write before validating/approving"),
	planMarkdown: optStr("plan: optional full plan.md markdown to write and journal"),
	decision: Type.Optional(
		Type.Object(
			{
				question: str("Question put to the user or assumption made"),
				answer: str("Recorded answer or assumption"),
			},
			{ description: "plan: record a decision between launches" },
		),
	),
	approve: optBool(
		"plan: whether to validate & request approval for goal.md (defaults to true unless only planMarkdown/decision was provided)",
	),
	// launch
	steps: Type.Optional(Type.Array(DagStepSchema, { description: "launch: topological DAG of steps to execute on WorkerRuntime" })),
	verify: optBool("launch: run full goal verification (checks + fresh verifier) after steps succeed, or standalone if steps is omitted"),
	background: optBool("launch: execute DAG in background, returning { runId, launch } immediately and posting herder:launch when done"),
	stop: optBool("launch: stop the currently running background launch"),
	checksOnly: optBool("launch: run goal checks directly without executing steps"),
	checks: optCheckIds("launch (checksOnly) / integrate: check IDs to run"),
	commit: optStr("launch (checksOnly) / review: commit-ish to check, or full candidate commit SHA from pending Foreman review"),
	resume: optInt("launch: resume a previous launch from its recorded start head, reusing finished steps"),
	concurrency: optInt("launch: max concurrent steps for this DAG"),
	resolveConflicts: optBool("launch: default resolveConflict flag for writing steps"),
	integrate: optBool("launch: default integrate flag for writing steps (default true)"),
	// integrate & review
	source: optStr("integrate: step key or commit SHA to integrate onto the run's integration line"),
	message: optStr("integrate: commit message for the integrated task"),
	task: optStr("integrate: optional plan task ID (e.g. T1)"),
	review: optStr("integrate / review: your personal assessment of the inspected diff and checks (required in Foreman mode)"),
	// deliver
	mode: Type.Optional(
		Type.Union([Type.Literal("series"), Type.Literal("branch"), Type.Literal("squash"), Type.Literal("uncommitted")], {
			description: "deliver: delivery mode (default series)",
		}),
	),
	curate: optBool("deliver: regroup commit series via curator role before delivering"),
	// findings
	title: optStr('findings: header title, e.g. "Improve: pick findings to run"'),
	findings: Type.Optional(Type.Array(FindingSchema, { minItems: 1, maxItems: 99, description: "findings: audit findings in table order" })),
});

// ---------------------------------------------------------------------------
// Session State, Kernel Snapshots & Host Bridge Integration

interface ActiveLaunchHandle {
	readonly launch: number;
	readonly controller: AbortController;
	readonly settled: Promise<HerderDagOutcome>;
	outcome?: HerderDagOutcome;
	silenced: boolean;
	stop(reason: string, waitMs: number, silence: "always" | "if-settled"): Promise<HerderDagOutcome | undefined>;
}

interface CachedPlanTasks {
	size: number;
	mtimeMs: number;
	tasks: PlanTask[];
}

interface HeldRun {
	runId: string;
	run: RunStore;
	lock: RunLock;
	vcs: Vcs;
	controller: AbortController;
	ops: Set<Promise<unknown>>;
	exclusive: Set<Promise<unknown>>;
	liveSteps: Map<string, OrchestrationHerderStep>;
	liveStage?: string;
	closing?: boolean;
	launch?: ActiveLaunchHandle;
	launching?: boolean;
	foremanReview?: PendingForemanReview;
	foremanSelector?: ReturnType<typeof createForemanWorkerSelector>;
	cachedPlanTasks?: CachedPlanTasks;
	unannounce?: () => void;
	announceNow?: () => void;
}

interface HerderSession {
	id: string;
	ctx: ExtensionContext;
	closed: boolean;
	vcs?: { cwd: string; vcs: Vcs };
	held?: HeldRun;
	timer?: ReturnType<typeof setInterval>;
	heartbeatInFlight?: boolean;
	statusText?: string;
}

function cachedPlanTasksOf(held: HeldRun): PlanTask[] {
	try {
		const st = statSync(held.run.paths.plan);
		const cached = held.cachedPlanTasks;
		if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
			return cached.tasks;
		}
		const tasks = planTasks(held.run);
		held.cachedPlanTasks = { size: st.size, mtimeMs: st.mtimeMs, tasks };
		return tasks;
	} catch {
		held.cachedPlanTasks = undefined;
		return [];
	}
}

const activeCheckSlots = new Set<string>();
const reply = <D>(content: string, details: D) => ({ content: [{ type: "text" as const, text: content }], details });

function modelRuntimeOf(registry: unknown): ModelRuntime | undefined {
	const runtime = (registry as { runtime?: { getModel?: unknown } } | undefined)?.runtime;
	return typeof runtime?.getModel === "function" ? (runtime as ModelRuntime) : undefined;
}

function repoNameOf(vcs: Vcs, run: RunStore): string {
	try {
		const common = vcs.commonDir();
		return savedProjectName(common) ?? repositoryName(common) ?? basename(vcs.topLevel());
	} catch {
		return basename(run.state().repo ?? "");
	}
}

const titleOfGoal = (goal: string) => clipText(collapseSpace(goal.split(/\r?\n/).find((part) => part.trim()) ?? ""), 100);

const unreadableRunError = (id: string, error: unknown) =>
	new Error(
		`Herder run ${id} cannot be read: ${errorMessage(error)}. Update Herder if a newer version wrote its journal; otherwise delete the run with /herder clean ${id}.`,
		{ cause: error },
	);

function unfinishedRunId(commonDir: string): string | null {
	const unreadable: Error[] = [];
	const runId = activeRun(commonDir, (id, error) => unreadable.push(unreadableRunError(id, error)));
	if (!runId && unreadable.length) throw unreadable[0];
	return runId;
}

function requireApproved(held: HeldRun): RunState {
	const state = held.run.state();
	if (isFinished(state)) throw new Error(`Herder run ${held.runId} is ${state.status}.`);
	if (!state.goal) {
		throw new Error(
			`The goal of Herder run ${held.runId} is not approved yet. Complete goal.md (${held.run.paths.goal}) and call herder { action: "plan" } first.`,
		);
	}
	if (hashGoal(readTextOrEmpty(held.run.paths.goal)) !== state.goal.sha256) {
		throw new Error(
			`goal.md (${held.run.paths.goal}) changed after approval. Restore the approved text; a different goal needs a new run.`,
		);
	}
	return state;
}

const isHeldBusy = (held: HeldRun) => Boolean(held.launch || held.launching || held.ops.size);

function requireIdle(held: HeldRun, what: string): void {
	if (held.launch || held.launching) {
		throw new Error(
			`${what} waits until launch ${held.launch?.launch ?? "(starting)"} settles: wait for its follow-up message or stop it with herder { action: "launch", stop: true }.`,
		);
	}
	if (held.ops.size) throw new Error(`${what} waits until the running Herder tool call finishes.`);
}

const withinTimeout = (promise: Promise<unknown>, ms: number) =>
	raceTimeout(
		promise.then(
			() => true,
			() => true,
		),
		ms,
		false,
	);

function formatDagSummary(outcome: HerderDagOutcome, runId: string): string {
	const lines = [
		`Herder launch ${outcome.launch} of run ${runId} ${outcome.status} (head ${shortSha12(outcome.head)}).`,
		`Steps: ${outcome.reused} reused, ${outcome.changed} changed, ${outcome.new} new.`,
	];
	for (const id of outcome.order) {
		const item = outcome.steps[id];
		if (!item) continue;
		const parts = [`- ${id}: ${item.status}`];
		if (item.step?.reused) parts.push("(reused)");
		if (item.step?.commit) parts.push(`commit ${shortSha12(item.step.commit)}`);
		if (item.integration) parts.push(`integration=${item.integration.status}`);
		if (item.error) parts.push(`— ${item.error}`);
		lines.push(parts.join(" "));
	}
	if (outcome.verification) {
		lines.push("", "Verification:", describeVerification(outcome.verification));
	}
	if (outcome.error && !outcome.order.some((id) => outcome.steps[id]?.error === outcome.error)) {
		lines.push(`Error: ${outcome.error}`);
	}
	const text = lines.join("\n");
	return text.length > FOLLOWUP_RESULT_LIMIT * 2 ? `${text.slice(0, FOLLOWUP_RESULT_LIMIT * 2)}\n[truncated]` : text;
}

function buildFollowUpMessage(outcome: HerderDagOutcome, run: RunStore): string {
	const summary = formatDagSummary(outcome, run.runId);
	const next =
		outcome.status === "completed"
			? outcome.verification
				? 'Check the verification verdict above; if met, deliver with herder { action: "deliver" } (or leave parked under propose-only policy).'
				: 'Check the step results above, then verify with herder { action: "launch", verify: true } or launch follow-up steps.'
			: `To retry, relaunch with herder { action: "launch", steps: [...], resume: ${outcome.launch} }; finished steps and integrations are reused.`;
	const refNote = outcome.resultRef ? `\nFull result: ${join(run.paths.dir, outcome.resultRef)}` : "";
	return `${summary}${refNote}\n\n${next}`;
}

function buildHerderSnapshot(
	held: HeldRun,
	state: RunState = held.run.state(),
	tasks: readonly PlanTask[] = cachedPlanTasksOf(held),
): OrchestrationHerderRun {
	const { done, total } = taskCounts(state, tasks);
	const stepsByKey = new Map<string, OrchestrationHerderStep>();

	for (const [key, rec] of state.steps) {
		stepsByKey.set(key, {
			stepId: key,
			label: rec.started?.label ?? rec.task ?? key,
			...(rec.started?.role ? { role: rec.started.role } : {}),
			status: rec.status,
			running: rec.status === "running",
			...(rec.started?.attempt !== undefined ? { attempt: rec.started.attempt } : {}),
			...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
			...(rec.completed?.commit
				? { summary: `commit ${shortSha12(rec.completed.commit)}` }
				: rec.failed?.message
					? { summary: rec.failed.message }
					: {}),
		});
	}

	for (const [key, live] of held.liveSteps) {
		const prev = stepsByKey.get(key);
		stepsByKey.set(key, { ...prev, ...live });
	}

	const steps = [...stepsByKey.values()];
	const launchActive = Boolean(held.launch || held.launching);
	const finished = isFinished(state);
	const running = !finished && (launchActive || held.ops.size > 0 || steps.some((s) => s.running));
	const completedSteps = steps.filter((s) => s.status === "ok" || s.status === "no_changes").length;
	const totalSteps = Math.max(steps.length, total);

	return {
		runId: held.runId,
		title: state.title ?? held.runId,
		status: state.status,
		running,
		launchActive,
		...(state.title ? { goal: state.title } : {}),
		...(total > 0 ? { planSummary: `${done}/${total} tasks integrated` } : {}),
		completedSteps,
		totalSteps,
		steps,
	};
}

function buildStatusLine(
	held: HeldRun,
	state: RunState = held.run.state(),
	tasks: readonly PlanTask[] = cachedPlanTasksOf(held),
): string | undefined {
	if (state.runId === undefined || isFinished(state)) return undefined;
	const parts: string[] = [];
	if (held.foremanReview) parts.push("awaiting Foreman review");
	if (held.liveStage) parts.push(statusPart(held.liveStage));
	const activeSteps = [...held.liveSteps.values()].filter((s) => s.running);
	if (activeSteps.length > 0) {
		parts.push(activeSteps.length === 1 ? statusPart(activeSteps[0]!.label) : `${activeSteps.length} steps`);
	}
	if (held.launching && !held.launch) parts.push("starting launch");
	else if (held.launch && !parts.length) parts.push(`launch ${held.launch.launch}`);
	const verified = state.verification?.head === state.integrationHead ? state.verification : undefined;
	if (!parts.length) {
		parts.push(state.status === "drafting" ? "drafting goal" : verified ? `verified ${verified.verdict}` : "ready");
	}
	const { done, total } = taskCounts(state, tasks);
	return `herder: ${parts.join(" · ")}${total ? ` · ${done}/${total} tasks` : ""}`;
}

function hasHerderBranchState(branch: readonly SessionEntry[] | undefined): boolean {
	return Boolean(
		branch?.some((e) => {
			if ((e.type === "custom" || e.type === "custom_message") && ACTIVE_BRANCH_TYPES.has(e.customType)) return true;
			if (e.type === "custom" && e.customType === "pi-extensions.command") {
				const data = e.data as { extension?: unknown; command?: unknown } | undefined;
				if (
					data?.extension === "orchestration" &&
					typeof data.command === "string" &&
					(data.command === "herder" || data.command.startsWith("herder-"))
				) {
					return true;
				}
			}
			return e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "herder";
		}),
	);
}

function hasSkillLocationsSinceCompaction(branch: readonly SessionEntry[] | undefined): boolean {
	if (!branch) return false;
	const lastCompaction = branch.findLastIndex((e) => e.type === "compaction");
	return (lastCompaction >= 0 ? branch.slice(lastCompaction + 1) : branch).some(
		(e) => e.type === "custom_message" && e.customType === SKILL_LOCATIONS_MESSAGE,
	);
}

// ---------------------------------------------------------------------------
// Main Registration (`registerHerder`)

export function registerHerder(pi: ExtensionAPI, kernel: OrchestrationKernel): void {
	const nonce = randomBytes(4).toString("hex");
	const sessions = new Map<string, HerderSession>();

	function activateHerderTool(): void {
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		const active = pi.getActiveTools();
		if (!active.includes("herder")) pi.setActiveTools([...active, "herder"]);
	}

	const lockId = (s: HerderSession) => `${s.id}#${nonce}`;

	async function vcsOf(s: HerderSession): Promise<Vcs> {
		if (s.vcs?.cwd !== s.ctx.cwd) s.vcs = { cwd: s.ctx.cwd, vcs: await openVcs(s.ctx.cwd) };
		return s.vcs.vcs;
	}

	async function proposeOnlyOf(s: HerderSession): Promise<ProposeOnlyPolicy | undefined> {
		if (!kernel.host.proposeOnly.hasActive()) return undefined;
		try {
			return proposeOnlyPolicyFor((await vcsOf(s)).commonDir(), kernel.host.proposeOnly);
		} catch {
			return undefined;
		}
	}

	function stopWorkersForRun(sessionId: string, runId: string, reason: string): number {
		let count = 0;
		for (const w of kernel.runtime.listWorkers(sessionId)) {
			if (w.runId === runId && isOrchestrationWorkerActive(w.status)) {
				count += kernel.runtime.stop(w.id, reason).length;
			}
		}
		return count;
	}

	function publishSnapshot(s: HerderSession, held?: HeldRun, state?: RunState, tasks?: readonly PlanTask[]): void {
		const target = held ?? s.held;
		if (!target) return;
		try {
			kernel.upsertHerderRun(s.id, buildHerderSnapshot(target, state, tasks));
		} catch {}
	}

	function refreshUi(s: HerderSession, prefolded?: RunState, preTasks?: readonly PlanTask[]): void {
		if (s.closed) return;
		const held = s.held;
		let state = prefolded;
		let tasks = preTasks;
		if (held) {
			try {
				state ??= held.run.state();
				tasks ??= cachedPlanTasksOf(held);
			} catch {}
			publishSnapshot(s, held, state, tasks);
		}
		let nextStatus: string | undefined;
		try {
			nextStatus = held ? buildStatusLine(held, state, tasks) : undefined;
		} catch {
			nextStatus = held ? `herder: ${held.runId}` : undefined;
		}
		if (nextStatus === s.statusText) return;
		s.statusText = nextStatus;
		try {
			s.ctx.ui.setStatus(STATUS_KEY, nextStatus);
		} catch {}
	}

	function clearTimer(s: HerderSession): void {
		if (s.timer !== undefined) clearInterval(s.timer);
		s.timer = undefined;
	}

	function attachRunAnnouncer(held: HeldRun): { dispose: () => void; emitNow: () => void } {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const emit = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			try {
				const { paths } = held.run;
				pi.events.emit(HERDER_RUN_EVENT, {
					runId: held.runId,
					runDir: paths.dir,
					journalPath: paths.journal,
					goalPath: paths.goal,
					planPath: paths.plan,
					repo: repoNameOf(held.vcs, held.run),
					title: held.run.state().title ?? "",
				});
			} catch {}
		};
		emit();
		const off = held.run.journal.onAppend(() => {
			if (timer !== undefined) return;
			timer = setTimeout(emit, RUN_EVENT_DEBOUNCE_MS);
			timer.unref?.();
		});
		return {
			emitNow: emit,
			dispose: () => {
				off();
				if (timer !== undefined) emit();
			},
		};
	}

	async function releaseHeldResources(held: HeldRun | undefined): Promise<void> {
		if (!held) return;
		held.unannounce?.();
		try {
			await releaseRunPoolWorktrees(held.vcs, held.runId);
		} catch {}
		try {
			held.lock.release();
		} catch {}
	}

	async function releaseSessionHold(s: HerderSession): Promise<void> {
		const held = s.held;
		clearTimer(s);
		s.held = undefined;
		if (held?.foremanReview) {
			held.foremanReview.cancel(new Error(`Herder run ${held.runId} was released before its Foreman review was answered.`));
		}
		kernel.host.sessionModes.set(s.id, "herder", false);
		if (held) publishSnapshot(s, held);
		refreshUi(s);
		await releaseHeldResources(held);
	}

	function handleLockLost(s: HerderSession, held: HeldRun, error: unknown): void {
		if (s.held !== held) return;
		held.closing = true;
		held.foremanReview?.cancel(new Error("run lock lost"));
		held.controller.abort(new Error("run lock lost"));
		const launch = held.launch;
		void launch?.stop("run lock lost", 0, "always");
		stopWorkersForRun(s.id, held.runId, "run lock lost");
		clearTimer(s);
		s.held = undefined;
		kernel.host.sessionModes.set(s.id, "herder", false);
		publishSnapshot(s, held);
		refreshUi(s);
		if (s.closed) return;
		s.ctx.ui.notify(`Herder lost run ${held.runId}: ${errorMessage(error)}`, "warning");
		if (launch) {
			pi.sendMessage(
				{
					customType: HERDER_LAUNCH_MESSAGE_TYPE,
					display: true,
					content: `Herder launch ${launch.launch} of run ${held.runId} was stopped because this session lost the run lock (${errorMessage(error)}). Do not wait for another follow-up. Tell the user; the run continues in the session that holds it, or here with /herder resume ${held.runId} once that lock is stale.`,
					details: { runId: held.runId, launch: launch.launch, status: "stopped", error: errorMessage(error) },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		}
	}

	function startHeartbeat(s: HerderSession): void {
		clearTimer(s);
		s.timer = setInterval(() => {
			const held = s.held;
			if (!held || s.closed || s.heartbeatInFlight) return;
			s.heartbeatInFlight = true;
			void held.lock
				.heartbeatAsync()
				.catch((error) => {
					handleLockLost(s, held, error);
				})
				.finally(() => {
					s.heartbeatInFlight = false;
				});
		}, LOCK_HEARTBEAT_MS);
		s.timer.unref?.();
	}

	async function checkLock(s: HerderSession, held: HeldRun): Promise<HeldRun> {
		try {
			await held.lock.heartbeatAsync();
		} catch (error) {
			handleLockLost(s, held, error);
			throw new Error(`Herder lost run ${held.runId}: ${errorMessage(error)}`, { cause: error });
		}
		return held;
	}

	function ensureSession(ctx: ExtensionContext): HerderSession {
		const id = ctx.sessionManager.getSessionId();
		let s = sessions.get(id);
		if (!s || s.closed) {
			s = { id, ctx, closed: false };
			sessions.set(id, s);
		}
		s.ctx = ctx;
		kernel.ensureSession(id);
		kernel.registerSessionHandlers(id, {
			stopHerder: (runId, scope) => handleHostStop(id, runId, scope),
		});
		return s;
	}

	function activeHeld(s: HerderSession): HeldRun | undefined {
		return s.held && !isFinished(s.held.run.state()) ? s.held : undefined;
	}

	async function listUnfinished(s: HerderSession, onError?: (runId: string, error: Error) => void): Promise<RunEntry[]> {
		return unfinishedRuns((await vcsOf(s)).commonDir(), onError);
	}

	async function impliedRunId(s: HerderSession): Promise<string | undefined> {
		const active = activeHeld(s);
		if (active) return active.runId;
		const unreadable: Error[] = [];
		const runs = await listUnfinished(s, (id, error) => unreadable.push(unreadableRunError(id, error)));
		if (runs.length > 1) throw new Error(severalRunsText(runs));
		if (runs.length === 1) return runs[0]!.runId;
		if (unreadable.length) throw unreadable.at(-1)!;
		return undefined;
	}

	async function holdRun(s: HerderSession, runId: string, run?: RunStore): Promise<HeldRun> {
		if (s.held?.runId === runId) return checkLock(s, s.held);
		if (s.held && isHeldBusy(s.held)) throw new Error(`Run ${s.held.runId} still has a launch or tool call running; stop it first.`);
		const vcs = await vcsOf(s);
		const store = run ?? openRun(vcs.commonDir(), runId);
		const state = store.state();
		if (isFinished(state)) throw new Error(`Herder run ${runId} is ${state.status}.`);
		let lock: RunLock;
		try {
			lock = acquireLock(store.paths.lock, lockId(s));
		} catch (error) {
			throw new Error(
				`Herder run ${runId} is in use: ${errorMessage(error)}. Another session can take it over once that heartbeat is older than ${LOCK_STALE_MS / 60_000} minutes.`,
				{ cause: error },
			);
		}
		if (s.held) await releaseSessionHold(s);
		const held: HeldRun = {
			runId,
			run: store,
			lock,
			vcs,
			controller: new AbortController(),
			ops: new Set(),
			exclusive: new Set(),
			liveSteps: new Map(),
		};
		const announcer = attachRunAnnouncer(held);
		held.unannounce = announcer.dispose;
		held.announceNow = announcer.emitNow;
		s.held = held;
		startHeartbeat(s);
		kernel.host.sessionModes.set(s.id, "herder", true);
		refreshUi(s, state);
		return held;
	}

	async function currentHeld(s: HerderSession): Promise<HeldRun> {
		const active = activeHeld(s);
		if (active) return checkLock(s, active);
		if (s.held && !isHeldBusy(s.held)) await releaseSessionHold(s);
		const runId = await impliedRunId(s);
		if (!runId) {
			throw new Error(
				"No active Herder run in this repository. Start one with /herder <goal> or continue one with /herder resume <runId>.",
			);
		}
		return holdRun(s, runId);
	}

	function selectHeld(s: HerderSession, runId?: string): Promise<HeldRun> {
		return runId ? holdRun(s, runId) : currentHeld(s);
	}

	async function peekRun(s: HerderSession, runId?: string): Promise<RunStore | undefined> {
		if (!runId && s.held) return s.held.run;
		const commonDir = (await vcsOf(s)).commonDir();
		const id = runId ?? unfinishedRunId(commonDir) ?? listRuns(commonDir).at(-1);
		return id ? openRun(commonDir, id) : undefined;
	}

	function runOp<T>(
		s: HerderSession,
		held: HeldRun,
		signal: AbortSignal | undefined,
		fn: (combined: AbortSignal, setStage: (text: string | undefined) => void) => T | Promise<T>,
		exclusive = false,
		initialStage?: string,
	): Promise<T> {
		if (held.closing) return Promise.reject(new Error(`Herder run ${held.runId} is being stopped.`));
		const combined = combineSignals(held.controller.signal, signal);
		const setStage = (text: string | undefined) => {
			if (s.closed || held.closing || s.held !== held) return;
			held.liveStage = text;
			refreshUi(s);
		};
		if (initialStage) setStage(initialStage);
		const promise = Promise.resolve().then(() => fn(combined, setStage));
		held.ops.add(promise);
		if (exclusive) held.exclusive.add(promise);
		refreshUi(s);
		const forget = () => {
			held.ops.delete(promise);
			held.exclusive.delete(promise);
			if (held.ops.size === 0) held.liveStage = undefined;
			refreshUi(s);
		};
		promise.then(forget, forget);
		return promise;
	}

	async function assertStartable(s: HerderSession): Promise<{ head: string; commonDir: string }> {
		const vcs = await vcsOf(s);
		let head: string;
		try {
			head = await vcs.head();
		} catch {
			throw new Error("Herder needs a repository with at least one commit.");
		}
		const commonDir = vcs.commonDir();
		if (s.held && isHeldBusy(s.held)) {
			throw new Error(`Run ${s.held.runId} still has a launch or tool call running in this session.`);
		}
		if (s.held) {
			let state: RunState;
			try {
				state = s.held.run.state();
			} catch (error) {
				throw unreadableRunError(s.held.runId, error);
			}
			if (!isFinished(state) && !isParked(state) && !((await proposeOnlyOf(s)) !== undefined && isBlocked(state))) {
				throw new Error(
					`Herder run ${s.held.runId} is unfinished in this session. Continue it with /herder resume ${s.held.runId}, abandon it with /herder abort ${s.held.runId}, or start another run in a separate session.`,
				);
			}
		}
		const unreadable: Error[] = [];
		await listUnfinished(s, (id, error) => unreadable.push(unreadableRunError(id, error)));
		if (unreadable.length) throw unreadable.at(-1)!;
		return { head, commonDir };
	}

	async function startNewRun(s: HerderSession, goal: string, fromTool = false): Promise<{ runId: string; prompt: string; run: RunStore }> {
		const { head, commonDir } = await assertStartable(s);
		const vcs = await vcsOf(s);
		const title = titleOfGoal(goal);
		const run = createRun(commonDir, {
			title,
			base: head,
			repo: vcs.topLevel(),
			goal: goalDraft(title),
			sessionId: s.id,
		});
		let held: HeldRun | undefined;
		try {
			held = await holdRun(s, run.runId, run);
			await vcs.updateRef(baseRef(run.runId), head, null);
			await vcs.updateRef(integrationRef(run.runId), head, null);
		} catch (error) {
			run.journal.append({ t: "run.finished", status: "failed", reason: `could not start: ${errorMessage(error)}` });
			if (held) await releaseSessionHold(s);
			throw error;
		}
		const skill = readSkillText();
		const prompt = buildStartPrompt(run, goal, skill, fromTool, (await proposeOnlyOf(s)) !== undefined);
		return { runId: run.runId, prompt, run };
	}

	function buildGoalContext(held: HeldRun) {
		const state = held.run.state();
		if (!state.goal) throw new Error(`The goal of Herder run ${held.runId} is not approved yet.`);
		let parsed: ReturnType<typeof parseGoal> | undefined;
		try {
			parsed = parseGoal(readTextOrEmpty(held.run.paths.goal));
		} catch {}
		return {
			checks: state.goal.checks,
			title: parsed?.title ?? state.title ?? "",
			maxAgents: Math.min(LIMITS.agentsPerRun, parsed?.budget.maxAgents ?? Infinity),
		};
	}

	function makeStepUpdateHandler(s: HerderSession, held: HeldRun): (update: HerderStepUpdate) => void {
		return (update) => {
			if (s.closed || held.closing || s.held !== held) return;
			const step: OrchestrationHerderStep = {
				stepId: update.stepId,
				label: update.label,
				role: update.role,
				status: update.status,
				running: update.running,
				...(update.attempt !== undefined ? { attempt: update.attempt } : {}),
				...(update.workerId !== undefined ? { workerId: update.workerId } : {}),
				...(update.sessionId !== undefined ? { sessionId: update.sessionId } : {}),
				...(update.summary !== undefined ? { summary: update.summary } : update.stage ? { summary: update.stage } : {}),
				...(update.worktreeBranch !== undefined ? { worktreeBranch: update.worktreeBranch } : {}),
			};
			held.liveSteps.set(update.stepId, step);
			refreshUi(s);
		};
	}

	function makeProgressHandler(s: HerderSession, held: HeldRun): () => void {
		return () => {
			let state: RunState | undefined;
			let tasks: PlanTask[] | undefined;
			try {
				state = held.run.state();
				tasks = cachedPlanTasksOf(held);
				void held.run.renderProgressAsync(tasks, state).catch(() => {});
			} catch {}
			if (s.held === held && !held.closing) refreshUi(s, state, tasks);
		};
	}

	function beginForemanReview(
		s: HerderSession,
		held: HeldRun,
		launch: number,
		candidate: IntegrationCandidate,
		signal: AbortSignal,
	): Promise<void> {
		signal.throwIfAborted();
		if (s.closed || held.closing || s.held !== held) {
			return Promise.reject(new Error(`This session no longer holds Herder run ${held.runId}.`));
		}
		if (held.foremanReview) {
			return Promise.reject(new Error(`Herder run ${held.runId} already has a pending Foreman review.`));
		}
		const info = pendingReviewInfo(held.runId, launch, candidate);
		return new Promise<void>((resolvePromise, rejectPromise) => {
			const settle = (error?: Error) => {
				if (held.foremanReview !== pending) return;
				held.foremanReview = undefined;
				signal.removeEventListener("abort", onAbort);
				refreshUi(s);
				if (error) rejectPromise(error);
				else resolvePromise();
			};
			const onAbort = () => settle(new Error(`Foreman review for ${info.commit} was cancelled.`, { cause: signal.reason }));
			const pending: PendingForemanReview = { info, accept: () => settle(), cancel: settle };
			held.foremanReview = pending;
			signal.addEventListener("abort", onAbort, { once: true });
			refreshUi(s);
			try {
				const maybePromise: unknown = pi.sendMessage(
					{
						customType: HERDER_LAUNCH_MESSAGE_TYPE,
						display: true,
						content: pendingReviewLines(info).join("\n"),
						details: { runId: held.runId, launch, pendingReview: info },
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				);
				if (maybePromise instanceof Promise) {
					void maybePromise.catch((error: unknown) =>
						settle(new Error(`Could not request a Foreman review. ${errorMessage(error)}`, { cause: error })),
					);
				}
			} catch (error) {
				settle(new Error(`Could not request a Foreman review. ${errorMessage(error)}`, { cause: error }));
			}
		});
	}

	async function resolveForemanReview(
		s: HerderSession,
		held: HeldRun,
		commit: string | undefined,
		review: string | undefined,
	): Promise<PendingReviewInfo> {
		const pending = held.foremanReview;
		if (!pending) throw new Error(`No Foreman review is pending for Herder run ${held.runId}.`);
		const { info } = pending;
		if (s.closed || held.closing || s.held !== held || held.launch?.launch !== info.launch) {
			const error = new Error(`The pending Foreman review for Herder run ${held.runId} is no longer attached to the active launch.`);
			pending.cancel(error);
			throw error;
		}
		requireReviewSummary(review, "herder review");
		if (!commit) throw new Error(`Review needs the pending candidate's full commit SHA (${info.commit}).`);
		if (commit !== info.commit) {
			throw new Error(`Commit ${commit} does not match the pending Foreman review candidate ${info.commit}.`);
		}
		const current = await held.vcs.readRef(integrationRef(held.runId));
		if (current !== info.parent) {
			const error = new Error(
				`The review for ${info.commit} is stale. Expected integration head ${info.parent}, found ${current ?? "missing"}.`,
			);
			pending.cancel(error);
			throw error;
		}
		pending.accept();
		return info;
	}

	function makeDagDeps(s: HerderSession, held: HeldRun, signal: AbortSignal, onStage?: (stage: string) => void) {
		const { checks, maxAgents } = buildGoalContext(held);
		const agentDir = resolveHostAgentDir(kernel.host) ?? getAgentDir();
		const roles = loadRoles({ cwd: s.ctx.cwd, agentDir });
		const ownerSessionFile = s.ctx.sessionManager.getSessionFile?.() ?? undefined;
		held.foremanSelector ??= createForemanWorkerSelector(kernel, pi, () => (s.closed ? undefined : s.ctx));
		return {
			runId: held.runId,
			store: held.run,
			vcs: held.vcs,
			runtime: kernel.runtime,
			ownerSessionId: s.id,
			ownerSessionFile,
			repo: repoNameOf(held.vcs, held.run),
			roles,
			checks,
			modelRuntime: modelRuntimeOf(s.ctx.modelRegistry),
			agentDir,
			parentCtx: s.ctx,
			maxAgents,
			signal,
			onProgress: makeProgressHandler(s, held),
			onStepUpdate: makeStepUpdateHandler(s, held),
			onStage,
			selectWorkerRoute: held.foremanSelector,
			beforeIntegrateAdvance: (candidate: IntegrationCandidate, intSignal: AbortSignal, launch: number) =>
				isForemanActive(kernel, s.id) ? beginForemanReview(s, held, launch, candidate, intSignal) : Promise.resolve(),
		};
	}

	async function startBackgroundDag(
		s: HerderSession,
		held: HeldRun,
		request: {
			steps: readonly HerderDagStep[];
			verify?: boolean;
			integrate?: boolean;
			resolveConflicts?: boolean;
			concurrency?: number;
			resume?: number;
		},
	): Promise<number> {
		requireIdle(held, "A launch");
		held.launching = true;
		refreshUi(s);

		const controller = new AbortController();
		const onHeldAbort = () => controller.abort(held.controller.signal.reason ?? new Error("run stopped"));
		if (held.controller.signal.aborted) onHeldAbort();
		else held.controller.signal.addEventListener("abort", onHeldAbort, { once: true });

		let resolveLaunch!: (n: number) => void;
		let rejectLaunch!: (err: unknown) => void;
		let launchResolved = false;
		const launchStarted = new Promise<number>((res, rej) => {
			resolveLaunch = (n) => {
				if (!launchResolved) {
					launchResolved = true;
					res(n);
				}
			};
			rejectLaunch = (err) => {
				if (!launchResolved) {
					launchResolved = true;
					rej(err);
				}
			};
		});

		const dagDeps = makeDagDeps(s, held, controller.signal, (stage) => {
			if (!s.closed && !held.closing && s.held === held) {
				held.liveStage = stage;
				refreshUi(s);
			}
		});

		const rawDone = runHerderDag(
			{
				...dagDeps,
				onLaunchStarted: (n) => resolveLaunch(n),
			},
			request,
		);

		rawDone.then(
			(outcome) => resolveLaunch(outcome.launch),
			(err) => rejectLaunch(err),
		);

		let launchNumber: number;
		try {
			launchNumber = await launchStarted;
		} catch (error) {
			held.controller.signal.removeEventListener("abort", onHeldAbort);
			held.launching = false;
			held.liveStage = undefined;
			refreshUi(s);
			throw error;
		}

		const activeLaunch: ActiveLaunchHandle = {
			launch: launchNumber,
			controller,
			silenced: false,
			settled: rawDone
				.catch(
					async (error: unknown): Promise<HerderDagOutcome> => ({
						launch: launchNumber,
						status: controller.signal.aborted ? "stopped" : "failed",
						head: (await held.vcs.readRef(integrationRef(held.runId))) ?? held.run.state().integrationHead ?? "",
						reused: 0,
						changed: 0,
						new: 0,
						steps: {},
						order: [],
						error: errorMessage(error),
					}),
				)
				.then((outcome) => {
					activeLaunch.outcome = outcome;
					held.controller.signal.removeEventListener("abort", onHeldAbort);
					if (held.launch === activeLaunch) held.launch = undefined;
					held.liveStage = undefined;
					refreshUi(s);
					if (!activeLaunch.silenced && !s.closed && s.held === held) {
						pi.sendMessage(
							{
								customType: HERDER_LAUNCH_MESSAGE_TYPE,
								display: true,
								content: buildFollowUpMessage(outcome, held.run),
								details: { runId: held.runId, ...outcome },
							},
							{ triggerTurn: true, deliverAs: "followUp" },
						);
					}
					return outcome;
				}),
			async stop(reason: string, waitMs: number, silence: "always" | "if-settled") {
				activeLaunch.silenced = true;
				held.foremanReview?.cancel(new Error(reason));
				controller.abort(new Error(reason));
				stopWorkersForRun(s.id, held.runId, reason);
				await (activeLaunch.outcome ? Promise.resolve(activeLaunch.outcome) : raceTimeout(activeLaunch.settled, waitMs, undefined));
				if (activeLaunch.outcome) return activeLaunch.outcome;
				if (silence === "if-settled") activeLaunch.silenced = false;
				return undefined;
			},
		};

		held.launch = activeLaunch;
		held.launching = false;
		refreshUi(s);
		return launchNumber;
	}

	async function executeDeliver(s: HerderSession, held: HeldRun, request: DeliveryRequest, signal?: AbortSignal): Promise<DeliveryOutcome> {
		if (!s.ctx.hasUI) throw new Error("Delivery needs an interactive session (TUI or RPC) so the user can confirm it.");
		requireApproved(held);
		requireIdle(held, "Delivery");
		const ctx = s.ctx;
		const { checks, title } = buildGoalContext(held);
		const agentDir = getAgentDir();
		const roles = loadRoles({ cwd: ctx.cwd, agentDir });
		const ownerSessionFile = ctx.sessionManager.getSessionFile?.() ?? undefined;
		try {
			return await runOp(
				s,
				held,
				signal,
				(combined, setStage) =>
					deliver(
						{
							runId: held.runId,
							store: held.run,
							vcs: held.vcs,
							runtime: kernel.runtime,
							ownerSessionId: s.id,
							ownerSessionFile,
							repo: repoNameOf(held.vcs, held.run),
							roles,
							checks,
							title,
							modelRuntime: modelRuntimeOf(ctx.modelRegistry),
							agentDir,
							parentCtx: ctx,
							signal: combined,
							onProgress: makeProgressHandler(s, held),
							onStage: (stage) => setStage(`delivering · ${stage}`),
							confirm: async (summary) => {
								setStage("awaiting delivery confirmation");
								try {
									return (await confirmDelivery(ctx, `Deliver Herder run ${held.runId}?`, summary, combined, kernel.host.structuredUi)) === true;
								} finally {
									setStage("delivering");
								}
							},
						},
						request,
					),
				true,
				"delivering",
			);
		} finally {
			if (s.held === held && !held.launch && !held.launching && isFinished(held.run.state())) {
				await releaseSessionHold(s);
			} else {
				refreshUi(s);
			}
		}
	}

	async function executeAbort(
		s: HerderSession,
		runId?: string,
		reason = "aborted by the user",
	): Promise<{ runId: string; warning?: string }> {
		const commonDir = (await vcsOf(s)).commonDir();
		const id = runId ?? (await impliedRunId(s));
		if (!id) throw new Error("No unfinished Herder run to abort.");
		const run = s.held?.runId === id ? s.held.run : openRun(commonDir, id);
		const state = run.state();
		if (isFinished(state)) throw new Error(`Herder run ${id} is already ${state.status}.`);
		const held = await holdRun(s, id, run);
		held.closing = true;
		held.foremanReview?.cancel(new Error("run aborted"));
		held.controller.abort(new Error("run aborted"));
		stopWorkersForRun(s.id, id, "run aborted");

		if (held.launch && !(await held.launch.stop("run aborted", DEFAULT_STOP_WAIT_MS, "always"))) {
			throw new Error(`Launch ${held.launch.launch} is still stopping; run /herder abort again in a moment.`);
		}
		if (held.ops.size && !(await withinTimeout(Promise.allSettled([...held.ops]), DEFAULT_STOP_WAIT_MS))) {
			throw new Error(`A Herder tool call of run ${id} is still stopping; run /herder abort again in a moment.`);
		}

		let warning: string | undefined;
		try {
			held.run.journal.append({ t: "run.finished", status: "abandoned", reason });
			try {
				await cleanupRun(held.vcs, held.vcs.commonDir(), id);
			} catch (error) {
				warning = cleanupWarning(id, error);
			}
			try {
				await held.run.renderProgressAsync(cachedPlanTasksOf(held), held.run.state());
			} catch {}
			return warning ? { runId: id, warning } : { runId: id };
		} finally {
			if (s.held === held) await releaseSessionHold(s);
			else {
				publishSnapshot(s, held);
				kernel.host.sessionModes.set(s.id, "herder", false);
			}
		}
	}

	async function handleHostStop(sessionId: string, runId: string, scope: OrchestrationHerderStopScope): Promise<boolean> {
		const s = sessions.get(sessionId);
		if (!s || s.closed) return false;
		if (scope === "launch") {
			const held = s.held?.runId === runId ? s.held : undefined;
			let stoppedAny = stopWorkersForRun(sessionId, runId, "stopped by host") > 0;
			if (held?.launch) {
				await held.launch.stop("stopped by host", DEFAULT_STOP_WAIT_MS, "if-settled");
				stoppedAny = true;
			} else if (held?.launching) {
				held.controller.abort(new Error("stopped by host"));
				stoppedAny = true;
			}
			if (held) refreshUi(s);
			return stoppedAny;
		}
		// scope === "run"
		const ownsRun =
			s.held?.runId === runId ||
			(await (async () => {
				try {
					return (await listUnfinished(s)).some((entry) => entry.runId === runId);
				} catch {
					return false;
				}
			})());
		if (!ownsRun) return false;
		await executeAbort(s, runId, "aborted by host");
		return true;
	}

	async function buildStatusReport(
		s: HerderSession,
		runId: string | undefined,
		unfinished?: readonly RunEntry[],
	): Promise<string> {
		const resolvedUnfinished = unfinished ?? (await listUnfinished(s));
		const run = await peekRun(s, runId);
		if (!run) return "No Herder runs in this repository.";
		const commonDir = (await vcsOf(s)).commonDir();
		const sid = lockId(s);
		const text = describeRun(run, run.state(), planTasks(run), {
			lock: readLock(run.paths.lock),
			sessionId: sid,
			launch: s.held?.runId === run.runId ? s.held.launch?.launch : undefined,
			now: new Date(),
		});
		const pendingReview = s.held?.runId === run.runId ? s.held.foremanReview?.info : undefined;
		return [
			text,
			...(pendingReview ? ["", ...pendingReviewLines(pendingReview)] : []),
			...parkedLines(resolvedUnfinished),
			...otherUnfinishedLines(resolvedUnfinished, run.runId, (id) => readLock(runPaths(commonDir, id).lock), sid),
		].join("\n");
	}

	async function approveGoalAction(
		s: HerderSession,
		held: HeldRun,
		ctx: ExtensionContext,
		signal: AbortSignal,
		setStage: (stage: string | undefined) => void,
	) {
		const state = held.run.state();
		if (isFinished(state)) throw new Error(`Herder run ${held.runId} is ${state.status}.`);
		const policy = proposeOnlyPolicyFor(held.vcs.commonDir(), kernel.host.proposeOnly);
		if (!policy && !ctx.hasUI) {
			throw new Error("plan goal approval needs an interactive session (TUI or RPC) so the user can confirm the goal.");
		}
		const source = readFileSync(held.run.paths.goal, "utf8");
		let goal;
		try {
			goal = parseGoal(source);
		} catch (error) {
			if (!(error instanceof GoalError)) throw error;
			return reply(
				`goal.md is not valid yet; fix these problems and call herder { action: "plan" } again:\n${error.problems.map((p) => `- ${p}`).join("\n")}`,
				{ approved: false, problems: error.problems },
			);
		}
		const sha256 = hashGoal(source);
		if (state.goal) {
			if (state.goal.sha256 === sha256) return reply("The goal is already approved.", { approved: true, sha256 });
			throw new Error(
				"The goal is already approved and frozen, but goal.md changed since. Restore the approved text; a different goal needs a new run.",
			);
		}

		const finalizeApproval = (event: JournalInput<GoalApprovedEvent>, text: string, details: Record<string, unknown>) => {
			held.run.journal.append(event);
			const nextState = held.run.state();
			const tasks = cachedPlanTasksOf(held);
			void held.run.renderProgressAsync(tasks, nextState).catch(() => {});
			held.announceNow?.();
			refreshUi(s, nextState, tasks);
			return reply(text, details);
		};

		if (policy) {
			const blocked = goal.checks.flatMap((spec) => {
				const reason = blockedCheckCommand(spec.command, held.run.paths.worktrees, policy);
				return reason ? [{ id: spec.id, command: spec.command, reason }] : [];
			});
			if (blocked.length) {
				return reply(
					`Propose-only approval refused: goal.md contains check command(s) disallowed by propose-only policy:\n${blocked.map((b) => `- check ${b.id}: ${b.reason}`).join("\n")}\nRevise ## Checks in goal.md and call herder { action: "plan" } again.`,
					{ approved: false, blocked: true, policy: policy.id, blockedChecks: blocked },
				);
			}
			return finalizeApproval(
				{
					t: "goal.approved",
					sha256,
					checks: goal.checks,
					approvedBy: "propose-only",
					authorization: policy.text,
					policy: policy.id,
				},
				`Goal approved under propose-only policy, without asking (${goal.criteria.length} criteria, ${goal.checks.length} checks). Delivery still waits for the user: never call herder { action: "deliver" }; once verified, leave the run parked for user review. Next: write plan.md (${held.run.paths.plan}) with task lines, then launch.`,
				{ approved: true, sha256, checks: goal.checks, approvedBy: "propose-only", policy: policy.id },
			);
		}

		setStage("awaiting goal approval");
		const review = await reviewGoal(ctx, `Approve Herder goal: ${goal.title}`, source, "The goal is frozen once approved.", signal, kernel.host.structuredUi);
		if (held.closing || isFinished(held.run.state())) throw new Error(`Herder run ${held.runId} is being stopped.`);
		if (review === undefined) {
			return reply(
				'The approval dialog was closed without an answer; goal.md is unchanged. Do not revise it: ask the user to confirm again, then call herder { action: "plan" } again.',
				{ approved: false, dismissed: true },
			);
		}
		if (review.choice !== "approve") {
			return review.note
				? reply(`The user did not approve the goal: ${review.note}. Revise goal.md accordingly and call herder { action: "plan" } again.`, {
						approved: false,
						note: review.note,
					})
				: reply('The user did not approve the goal. Ask what to change, revise goal.md, and call herder { action: "plan" } again.', {
						approved: false,
					});
		}
		if (hashGoal(readFileSync(held.run.paths.goal, "utf8")) !== sha256) {
			throw new Error('goal.md changed while the user was reviewing it; call herder { action: "plan" } again.');
		}
		return finalizeApproval(
			{ t: "goal.approved", sha256, checks: goal.checks, approvedBy: "user" },
			`Goal approved (${goal.criteria.length} criteria, ${goal.checks.length} checks). Next: write plan.md (${held.run.paths.plan}) with task lines, then launch.`,
			{ approved: true, sha256, checks: goal.checks },
		);
	}

	const proposeOnlyMayAbort = (held: HeldRun, state: RunState, policy: ProposeOnlyPolicy): boolean =>
		state.goal?.event.approvedBy === "propose-only" ||
		sincePolicy(policy, held.run.journal.read().find((e) => e.t === "run.started")?.at);

	// -----------------------------------------------------------------------
	// Lifecycle Hooks & Auto-Activation

	const onSessionBind = (_event: unknown, ctx: ExtensionContext) => {
		ensureSession(ctx);
		if (kernel.host.proposeOnly.hasActive() || hasHerderBranchState(ctx.sessionManager?.getBranch?.())) {
			activateHerderTool();
		}
	};

	pi.on("session_start", onSessionBind);
	pi.on("session_tree", onSessionBind);

	const maybeSkillLocations = (branch: readonly SessionEntry[] | undefined) =>
		hasSkillLocationsSinceCompaction(branch)
			? undefined
			: { message: { customType: SKILL_LOCATIONS_MESSAGE, content: skillLocationsContent(), display: false } };

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType === "custom") {
			if (event.message.customType === PROMPT_TYPE || event.message.customType === HERDER_LAUNCH_MESSAGE_TYPE) {
				activateHerderTool();
				return undefined;
			}
			if (kernel.host.proposeOnly.hasActive() || (typeof event.message.content === "string" && HERDER_MENTION_RE.test(event.message.content))) {
				activateHerderTool();
				return maybeSkillLocations(ctx.sessionManager?.getBranch?.());
			}
			return undefined;
		}
		if (event.messageType === "user" && typeof event.prompt === "string" && HERDER_MENTION_RE.test(event.prompt)) {
			activateHerderTool();
			return event.prompt.includes(SKILLS_DIR) ? undefined : maybeSkillLocations(ctx.sessionManager?.getBranch?.());
		}
		return undefined;
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const s = sessions.get(id);
		const held = s?.held;
		sessions.delete(id);
		if (s) {
			s.closed = true;
			clearTimer(s);
		}
		if (held) {
			held.closing = true;
			held.foremanReview?.cancel(new Error("session shutdown"));
			held.controller.abort(new Error("session shutdown"));
			stopWorkersForRun(id, held.runId, "session shutdown");
		}
		if (held?.launch) {
			try {
				await held.launch.stop("session shutdown", 0, "always");
			} catch {}
		}
		const work = held ? Promise.allSettled([...held.ops, ...(held.launch ? [held.launch.settled] : [])]) : undefined;
		const settled = !work || (await withinTimeout(work, DEFAULT_STOP_WAIT_MS));
		kernel.host.sessionModes.set(id, "herder", false);
		try {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		} catch {}
		if (settled) await releaseHeldResources(held);
		else void work.finally(() => void releaseHeldResources(held));
	});

	// -----------------------------------------------------------------------
	// Unified `herder` Tool

	pi.registerTool({
		name: "herder",
		label: "Herder",
		defaultActive: false,
		executionMode: "sequential",
		description:
			"Durable, verified coding run engine on WorkerRuntime. Actions: start (create a run at HEAD), plan (write goal.md/plan.md, record decisions, validate & approve goal), launch (run topological DAG steps + serial integration + optional verification, run checksOnly, or stop background launch), integrate (directly integrate a checked step/commit onto the integration line; requires review in Foreman mode), review (approve a paused Foreman launch integration candidate after inspecting its diff and checks), status (inspect run progress), deliver (atomically deliver verified run after confirmation; blocked under propose-only policy), abort (stop and abandon run), findings (interactive audit findings picker).",
		promptSnippet:
			"Run durable, verified Herder coding runs (start, plan, launch DAG steps, integrate, review, status, deliver, abort, findings)",
		parameters: HerderToolParameters,
		prepareArguments: (raw: unknown) => omitBlankOptionals(HerderToolParameters, raw),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const s = ensureSession(ctx);

			switch (params.action) {
				case "start": {
					const goal = params.goal?.trim();
					if (!goal) throw new Error("herder start requires a non-empty goal.");
					const { runId, prompt, run } = await startNewRun(s, goal, true);
					return reply(prompt, {
						runId,
						action: "start",
						goalPath: run.paths.goal,
						planPath: run.paths.plan,
						runDir: run.paths.dir,
					});
				}

				case "status": {
					const run = await peekRun(s, params.runId);
					if (!run) return reply("No Herder runs in this repository.", { runId: undefined });
					const state = run.state();
					const unfinished = await listUnfinished(s);
					const parked = unfinished
						.filter((e) => isParked(e.state))
						.map(({ runId, state: o }) => ({ runId, title: o.title, head: o.verification!.head }));
					const otherUnfinished = unfinished
						.filter((e) => e.runId !== run.runId && !isParked(e.state))
						.map(({ runId, state: o }) => ({ runId, title: o.title, status: o.status }));
					const pendingReview = s.held?.runId === run.runId ? s.held.foremanReview?.info : undefined;
					return reply(await buildStatusReport(s, params.runId, unfinished), {
						...runDetails(run, state, planTasks(run)),
						parked,
						...(pendingReview ? { pendingReview } : {}),
						...(otherUnfinished.length ? { otherUnfinished } : {}),
					});
				}

				case "plan": {
					const held = await selectHeld(s, params.runId);
					const state = held.run.state();
					if (isFinished(state)) throw new Error(`Herder run ${held.runId} is ${state.status}.`);

					if (params.goalMarkdown !== undefined) {
						if (state.goal && hashGoal(params.goalMarkdown) !== state.goal.sha256) {
							throw new Error(
								"The goal is already approved and frozen; goalMarkdown cannot modify an approved goal. A different goal needs a new run.",
							);
						}
						writeAtomic(held.run.paths.goal, params.goalMarkdown);
						held.announceNow?.();
					}

					let planUpdated = false;
					if (params.planMarkdown !== undefined) {
						writeAtomic(held.run.paths.plan, params.planMarkdown);
						held.cachedPlanTasks = undefined;
						const sha256 = sha256Hex(params.planMarkdown);
						if (sha256 !== state.planSha256) held.run.journal.append({ t: "plan.updated", sha256 });
						const nextState = held.run.state();
						const tasks = cachedPlanTasksOf(held);
						void held.run.renderProgressAsync(tasks, nextState).catch(() => {});
						held.announceNow?.();
						refreshUi(s, nextState, tasks);
						planUpdated = true;
					}

					let recordedDecision: { question: string; answer: string } | undefined;
					if (params.decision !== undefined) {
						const question = params.decision.question.trim();
						const answer = params.decision.answer.trim();
						if (!question || !answer) throw new Error("plan decision requires non-empty question and answer.");
						held.run.journal.append({ t: "decision.recorded", question, answer });
						const nextState = held.run.state();
						const tasks = cachedPlanTasksOf(held);
						void held.run.renderProgressAsync(tasks, nextState).catch(() => {});
						refreshUi(s, nextState, tasks);
						recordedDecision = { question, answer };
					}

					const shouldApprove =
						params.approve === true ||
						(params.approve !== false &&
							(params.goalMarkdown !== undefined || (params.planMarkdown === undefined && params.decision === undefined)));

					if (!shouldApprove) {
						const parts: string[] = [];
						const tasks = cachedPlanTasksOf(held);
						if (params.goalMarkdown !== undefined) parts.push(`Updated goal.md (${held.run.paths.goal}).`);
						if (planUpdated) parts.push(`Updated plan.md (${tasks.length} task(s)).`);
						if (recordedDecision) parts.push("Decision recorded.");
						return reply(parts.join(" ") || "Plan updated.", {
							runId: held.runId,
							...(planUpdated ? { planUpdated: true, tasks } : {}),
							...(recordedDecision ? { question: recordedDecision.question, answer: recordedDecision.answer } : {}),
						});
					}

					return runOp(
						s,
						held,
						signal,
						(combined, setStage) => approveGoalAction(s, held, ctx, combined, setStage),
						true,
						"reviewing goal",
					);
				}

				case "launch": {
					const held = await selectHeld(s, params.runId);
					if (params.stop === true) {
						const launch = held.launch;
						if (!launch) throw new Error("No launch is running.");
						const outcome = await launch.stop("stopped by the main model", DEFAULT_STOP_WAIT_MS, "if-settled");
						if (!outcome) {
							return reply(`Launch ${launch.launch} is stopping; a follow-up message will report its outcome.`, {
								runId: held.runId,
								launch: launch.launch,
								status: "stopping",
							});
						}
						refreshUi(s);
						return reply(formatDagSummary(outcome, held.runId), { runId: held.runId, ...outcome });
					}

					const state = requireApproved(held);

					if (params.checksOnly === true) {
						if (held.exclusive.size) throw new Error("A check waits until the running Herder tool call finishes.");
						const allChecks = state.goal!.checks;
						const specs = params.checks
							? resolveCheckSpecs(
									allChecks,
									params.checks,
									(id, known) => `Unknown check id(s): ${id}. goal.md declares: ${known || "none"}.`,
								)
							: allChecks;
						const commit = params.commit
							? await held.vcs.resolve(params.commit)
							: await requireIntegrationHead(held.vcs, held.runId, `Herder run ${held.runId} has no integration ref.`);
						const results = await runOp(
							s,
							held,
							signal,
							(combined, setStage) =>
								runChecksInWorktree(specs, {
									runId: held.runId,
									vcs: held.vcs,
									store: held.run,
									slot: CHECK_SLOT,
									commit,
									purpose: "manual",
									signal: combined,
									activeSlots: activeCheckSlots,
									onCheck: (id) => setStage(`checking ${id}`),
									onProgress: makeProgressHandler(s, held),
									proposeOnly: kernel.host.proposeOnly,
								}),
							false,
							"checking",
						);
						return reply(describeChecks(results), { runId: held.runId, checks: results });
					}

					if (params.resume !== undefined && !state.launches.has(params.resume)) {
						throw new Error(`Launch ${params.resume} does not exist in run ${held.runId}.`);
					}
					const steps = (params.steps ?? []) as HerderDagStep[];
					const verify = params.verify === true;
					if (steps.length === 0 && !verify) {
						throw new Error("herder launch requires steps, verify: true, checksOnly: true, or stop: true.");
					}

					const dagRequest = {
						steps,
						verify,
						...(params.integrate !== undefined ? { integrate: params.integrate } : {}),
						...(params.resolveConflicts !== undefined ? { resolveConflicts: params.resolveConflicts } : {}),
						...(params.concurrency !== undefined ? { concurrency: params.concurrency } : {}),
						...(params.resume !== undefined ? { resume: params.resume } : {}),
					};

					if (params.background === true) {
						const launch = await startBackgroundDag(s, held, dagRequest);
						return reply(
							`Launch ${launch} started in the background${params.resume ? ` (resuming launch ${params.resume})` : ""}. A follow-up message will report its result; do not poll.`,
							{ runId: held.runId, launch },
						);
					}

					const foremanOn = isForemanActive(kernel, s.id);
					if (foremanOn) {
						const agentDir = resolveHostAgentDir(kernel.host) ?? getAgentDir();
						const roles = loadRoles({ cwd: s.ctx.cwd, agentDir });
						const wouldIntegrateWriter = steps.some((step) => {
							const role = resolveRole(roles, step.role ?? "worker");
							const isWriter = step.write ?? role?.write ?? true;
							return isWriter && (step.integrate ?? params.integrate ?? true);
						});
						if (wouldIntegrateWriter) {
							throw new Error(
								'In Foreman mode, launches that integrate writing steps must run with background: true so you can personally review each checked commit via herder { action: "review", commit, review } before it advances the integration head (or pass integrate: false and integrate directly via herder { action: "integrate", source, message, review }).',
							);
						}
					}

					requireIdle(held, "A launch");
					const outcome = await runOp(
						s,
						held,
						signal,
						(combined, setStage) =>
							runHerderDag(
								makeDagDeps(s, held, combined, (stage) => setStage(stage)),
								dagRequest,
							),
						true,
						verify && steps.length === 0 ? "verifying" : "launching",
					);
					refreshUi(s);
					const unintegratedGuidance = foremanOn
						? outcome.order
								.map((id) => outcome.steps[id])
								.filter((o) => o && o.status === "ok" && o.step?.commit && !o.integration)
								.map((o) => foremanStepGuidance(outcome.head, o!.step!.commit!))
								.join("\n\n")
						: "";
					const text = unintegratedGuidance
						? `${formatDagSummary(outcome, held.runId)}\n\n${unintegratedGuidance}`
						: formatDagSummary(outcome, held.runId);
					return reply(text, { runId: held.runId, ...outcome });
				}

				case "integrate": {
					const held = await selectHeld(s, params.runId);
					const state = requireApproved(held);
					requireIdle(held, "A direct integration");
					const rawSource = params.source?.trim();
					const message = params.message?.trim();
					if (!rawSource) throw new Error("herder integrate requires a non-empty source (step key or commit SHA).");
					if (!message) throw new Error("herder integrate requires a non-empty message.");
					const allChecks = state.goal!.checks;
					if (params.checks) {
						resolveCheckSpecs(
							allChecks,
							params.checks,
							(id, known) => `Unknown check id(s): ${id}. goal.md declares: ${known || "none"}.`,
						);
					}
					const step = state.steps.get(rawSource);
					if (step?.status === "gate_failed") {
						const failed = failedCheckIds(step.completed?.checks);
						throw gateFailedError(rawSource, failed, step.completed?.commit, true);
					}
					if (step && !step.completed?.commit) {
						throw new Error(`Step ${rawSource} has no commit to integrate (status ${step.status}).`);
					}
					const sourceCommit = await held.vcs.resolve(step?.completed?.commit ?? rawSource);
					const refused = findGateFailedCommit(state, sourceCommit);
					if (refused) throw gateFailedError(refused.key, refused.failedChecks, refused.commit, true);
					if (isForemanActive(kernel, s.id)) {
						requireReviewSummary(params.review, "herder integrate");
					}
					const integrator = createIntegrator({
						runId: held.runId,
						store: held.run,
						vcs: held.vcs,
						checks: allChecks,
						signal: held.controller.signal,
						onProgress: makeProgressHandler(s, held),
						proposeOnly: kernel.host.proposeOnly,
					});
					const intOpts = {
						message,
						...(params.task?.trim() ? { task: params.task.trim() } : {}),
						...(params.checks ? { checks: params.checks } : {}),
					};
					const result = await runOp(
						s,
						held,
						signal,
						(combined, setStage) =>
							integrator.integrate(sourceCommit, intOpts, {
								signal: combined,
								onCheck: (id) => setStage(`${intOpts.task ? `${intOpts.task} ` : ""}integrating · check ${id}`),
							}),
						false,
						`${intOpts.task ? `${intOpts.task} ` : ""}integrating`,
					);
					refreshUi(s);
					return reply(describeIntegration(result), { runId: held.runId, ...result });
				}

				case "review": {
					const held = await selectHeld(s, params.runId);
					requireApproved(held);
					signal?.throwIfAborted();
					const info = await resolveForemanReview(s, held, params.commit?.trim(), params.review);
					return reply(
						`Review accepted for ${info.commit}. Launch ${info.launch} will continue and send a follow-up. Do not poll.`,
						{ ...info, action: "review", review: params.review?.trim() },
					);
				}

				case "deliver": {
					const policy = await proposeOnlyOf(s);
					if (policy) throw new Error(PROPOSE_ONLY_DELIVER_BLOCKED_MESSAGE);
					if (!ctx.hasUI) throw new Error("herder deliver needs an interactive session (TUI or RPC) so the user can confirm delivery.");
					const held = await selectHeld(s, params.runId);
					const outcome = await executeDeliver(
						s,
						held,
						{ mode: (params.mode ?? "series") as DeliveryMode, ...(params.curate ? { curate: true } : {}) },
						signal,
					);
					return reply(describeDelivery(outcome), outcome);
				}

				case "abort": {
					const held = await selectHeld(s, params.runId);
					const state = held.run.state();
					if (isFinished(state)) throw new Error(`Herder run ${held.runId} is ${state.status}.`);
					const policy = proposeOnlyPolicyFor(held.vcs.commonDir(), kernel.host.proposeOnly);
					if (policy) {
						if (!proposeOnlyMayAbort(held, state, policy)) {
							throw new Error(
								`Herder run ${held.runId} predates the active propose-only policy and its goal was not approved under it, so abandoning it needs user confirmation: leave the run as it is; the user can abort it with /herder abort ${held.runId}.`,
							);
						}
						const { runId, warning } = await executeAbort(
							s,
							held.runId,
							`aborted under propose-only policy (${policy.id})`,
						);
						return reply(
							`Abandoned Herder run ${runId} under propose-only policy, without asking.${warning ? ` Warning: ${warning}` : ""}`,
							{ runId, aborted: true, policy: policy.id, ...(warning ? { warning } : {}) },
						);
					}
					if (!ctx.hasUI) {
						throw new Error("abort needs an interactive session (TUI or RPC) so the user can confirm abandoning the run.");
					}
					const summary = describeRun(held.run, state, cachedPlanTasksOf(held), {
						lock: readLock(held.run.paths.lock),
						sessionId: lockId(s),
						launch: s.held?.runId === held.runId ? s.held.launch?.launch : undefined,
						now: new Date(),
					});
					const title = `Abort Herder run ${held.runId}${state.title ? `: ${state.title}` : ""}?`;
					const body = `${summary}\n\nAborting stops the run, marks it abandoned, and removes its refs/herder/${held.runId}/ refs and worktrees.`;
					const answer = await runOp(
						s,
						held,
						signal,
						async (combined) => {
							const confirmed = await confirmLong(ctx, title, body, combined, kernel.host.structuredUi);
							if (held.closing || isFinished(held.run.state())) throw new Error(`Herder run ${held.runId} is being stopped.`);
							return confirmed;
						},
						true,
						"awaiting abort confirmation",
					);
					if (answer === undefined) {
						return reply(`The abort dialog was closed without an answer; Herder run ${held.runId} is still active.`, {
							runId: held.runId,
							aborted: false,
							dismissed: true,
						});
					}
					if (!answer) {
						return reply(`The user did not abort Herder run ${held.runId}; the run is still active.`, {
							runId: held.runId,
							aborted: false,
						});
					}
					const { runId, warning } = await executeAbort(s, held.runId);
					return reply(`Abandoned Herder run ${runId}.${warning ? ` Warning: ${warning}` : ""}`, {
						runId,
						aborted: true,
						...(warning ? { warning } : {}),
					});
				}

				case "findings": {
					const title = params.title?.trim();
					const findings = params.findings as Finding[] | undefined;
					if (!title) throw new Error("herder findings requires a non-empty title.");
					if (!findings || findings.length === 0) throw new Error("herder findings requires at least one finding.");
					const details = await pickFindings(ctx, title, findings, {
						signal,
						proposeOnly: await proposeOnlyOf(s),
						structuredUi: kernel.host.structuredUi,
					});
					return pickResult(findings.length, details);
				}
			}
		},
	});

	// -----------------------------------------------------------------------
	// Slash Commands (`/herder`, `/herder-improve`, `/herder-simplify`)

	function sendPromptMessage(content: string, details: Record<string, unknown>): void {
		activateHerderTool();
		pi.sendMessage({ customType: PROMPT_TYPE, display: true, content, details }, { triggerTurn: true, deliverAs: "followUp" });
	}

	async function handleResumeCommand(s: HerderSession, runId: string | undefined): Promise<string> {
		const commonDir = (await vcsOf(s)).commonDir();
		const id = runId ?? (await impliedRunId(s));
		if (!id) throw new Error("nothing to resume: no unfinished Herder run in this repository");
		const run = s.held?.runId === id ? s.held.run : openRun(commonDir, id);
		const state = run.state();
		if (isFinished(state)) throw new Error(`nothing to resume: Herder run ${id} is ${state.status}`);
		if (s.held?.runId === id && s.held.launch) {
			throw new Error(
				`Launch ${s.held.launch.launch} of run ${id} is still running in this session; its follow-up message will report the result.`,
			);
		}
		const held = await holdRun(s, id, run);
		const tasks = cachedPlanTasksOf(held);
		const heldState = held.run.state();
		await held.run.renderProgressAsync(tasks, heldState);
		sendPromptMessage(buildResumePrompt(held.run, heldState, tasks, readSkillText(), (await proposeOnlyOf(s)) !== undefined), {
			runId: id,
			action: "resume",
		});
		return `Resumed Herder run ${id}.`;
	}

	async function handleCleanCommand(s: HerderSession, runId: string | undefined): Promise<string> {
		const vcs = await vcsOf(s);
		const commonDir = vcs.commonDir();
		const deleted: string[] = [];
		const now = new Date();
		for (const id of runId ? [runId] : listRuns(commonDir)) {
			let run: RunStore;
			try {
				run = openRun(commonDir, id);
			} catch (error) {
				if (runId) throw error;
				continue;
			}
			let state: RunState | undefined;
			try {
				state = run.state();
			} catch {
				if (!runId) continue;
			}
			if (!state) {
				const lock = readLock(run.paths.lock);
				if (lock && lock.sessionId !== lockId(s) && !isStale(lock, now)) {
					const age = lockAgeSeconds(lock.heartbeatAt, now);
					throw new Error(
						`Herder run ${id} is in use: run is locked by session ${lock.sessionId} (pid ${lock.pid} on ${lock.host}, heartbeat ${age}s ago). It can be deleted once that heartbeat is older than ${LOCK_STALE_MS / 60_000} minutes.`,
					);
				}
			}
			if (state && !isFinished(state)) {
				if (runId) throw new Error(`Herder run ${id} is unfinished (${state.status}); abort it first with /herder abort ${id}.`);
				continue;
			}
			if (s.held?.runId === id) {
				if (isHeldBusy(s.held)) throw new Error(`Run ${id} still has a Herder tool call running; clean it once that finishes.`);
				await releaseSessionHold(s);
			}
			await cleanupRun(vcs, commonDir, id);
			await rm(run.paths.dir, { recursive: true, force: true });
			deleted.push(id);
		}
		return deleted.length ? `Deleted ${deleted.length} Herder run(s): ${deleted.join(", ")}.` : "No finished Herder runs to delete.";
	}

	pi.registerCommand("herder", {
		description: "Durable, verified coding runs: /herder <goal> | status | resume | deliver [runId] [mode] [--curate] | abort | clean",
		getArgumentCompletions: (prefix) =>
			completeWords(prefix, (prior) => (!prior.length ? SUBCOMMANDS : prior[0] === "deliver" ? [...DELIVERY_MODES, "--curate"] : [])),
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			pi.appendEntry("pi-extensions.command", { command: "herder", kind: "extension", extension: "orchestration" });
			try {
				const command = parseCommand(args);
				if (command.action === "help") {
					ctx.ui.notify(USAGE, "info");
					return;
				}
				const s = ensureSession(ctx);
				switch (command.action) {
					case "start": {
						const { runId, prompt } = await startNewRun(s, command.goal);
						sendPromptMessage(prompt, { runId, action: "start" });
						ctx.ui.notify(`Started Herder run ${runId}.`, "info");
						break;
					}
					case "status":
						ctx.ui.notify(await buildStatusReport(s, command.runId), "info");
						break;
					case "resume":
						ctx.ui.notify(await handleResumeCommand(s, command.runId), "info");
						break;
					case "abort": {
						const { runId, warning } = await executeAbort(s, command.runId);
						ctx.ui.notify(`Abandoned Herder run ${runId}.${warning ? ` Warning: ${warning}` : ""}`, warning ? "warning" : "info");
						break;
					}
					case "clean":
						ctx.ui.notify(await handleCleanCommand(s, command.runId), "info");
						break;
					case "deliver": {
						const outcome = await executeDeliver(s, await selectHeld(s, command.runId), { mode: command.mode, curate: command.curate });
						ctx.ui.notify(describeDelivery(outcome), outcome.status === "delivered" ? "info" : "warning");
						break;
					}
				}
			} catch (error) {
				ctx.ui.notify(errorMessage(error), "error");
			}
		},
	});

	const auditDescriptions: Record<AuditKind, string> = {
		improve:
			"Read-only audit for vetted improvements; pick findings to run with Herder: /herder-improve [quick|standard|deep] [focus|path|branch|next] [--lang <language>] [--auto]",
		simplify:
			"Read-only audit for vetted simplifications; pick findings to run with Herder: /herder-simplify [quick|standard|deep] [focus|path|branch] [--lang <language>] [--auto]",
	};

	for (const kind of ["improve", "simplify"] as const) {
		pi.registerCommand(`herder-${kind}`, {
			description: auditDescriptions[kind],
			getArgumentCompletions: (prefix) => completeWords(prefix, () => AUDIT_WORDS[kind]),
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				pi.appendEntry("pi-extensions.command", { command: `herder-${kind}`, kind: "extension", extension: "orchestration" });
				try {
					if (!ctx.hasUI) {
						throw new Error(`/herder-${kind} needs an interactive session (TUI or RPC): the audit ends in a run you approve.`);
					}
					const s = ensureSession(ctx);
					await assertStartable(s);
					const invocation = parseAudit(args);
					sendPromptMessage(buildAuditPrompt(kind, invocation, (await vcsOf(s)).topLevel(), (await proposeOnlyOf(s)) !== undefined), {
						action: kind,
						invocation,
						skillDir: auditSkillDir(kind),
					});
					ctx.ui.notify(`Started the read-only /herder-${kind} audit.`, "info");
				} catch (error) {
					ctx.ui.notify(errorMessage(error), "error");
				}
			},
		});
	}
}
