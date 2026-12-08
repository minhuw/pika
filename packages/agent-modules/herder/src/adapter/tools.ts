import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { GoalError, hashGoal, parseGoal } from "../artifacts/goal.ts";
import { THINKING_LEVELS } from "../config.ts";
import { findGateFailedCommit, type RunState } from "../journal/fold.ts";
import { readLock } from "../run/lock.ts";
import { AGENT_OPTION_KEYS, type AgentOptions, type DeliveryMode, type GoalApprovedEvent, type JournalInput } from "../types.ts";
import { errorMessage, failedCheckIds, gateFailedError } from "../utils.ts";
import { validateScript } from "../workflow/validate.ts";
import { DELIVERY_MODES, startRun, statusReport } from "./commands.ts";
import { confirmLong, reviewGoal } from "./confirm.ts";
import { describeChecks, describeDelivery, describeIntegration, describeStep, describeVerification } from "./format.ts";
import type { StatusReport } from "./runtime.ts";
import { requireApproved, requireIdle, type Held, type Herder, type Session } from "./session.ts";
import { blockedCheckCommand, sinceGrant, standingGrant, type StandingApproval } from "./standing.ts";
import { describeRun, isFinished, isParked, planTasks, runDetails } from "./status.ts";

const literals = <T extends string>(values: readonly T[], description?: string) =>
	Type.Union(values.map((value) => Type.Literal(value)), description ? { description } : {});
const str = (description?: string) => Type.String(description ? { minLength: 1, description } : { minLength: 1 });
const optStr = (description?: string) => Type.Optional(str(description));
const optBool = (description?: string) => Type.Optional(Type.Boolean(description ? { description } : {}));
const optInt = (description?: string) => Type.Optional(Type.Integer(description ? { minimum: 1, description } : { minimum: 1 }));
const RUN_ID_PATTERN = "^\\d{8}-\\d{6}-[0-9a-f]{4}$";
const optRunId = (description: string) => Type.Optional(Type.String({ pattern: RUN_ID_PATTERN, description }));
const optCheckIds = (description: string) => Type.Optional(Type.Array(str(), { description }));

const RunParameters = Type.Object({
	action: literals(["start", "status", "approve_goal", "record_decision", "abort"] as const),
	runId: optRunId("Run id; default: the active run"),
	goal: optStr("start: the goal text, as for /herder <goal>; its first line becomes the run title"),
	question: optStr("record_decision: the question put to the user"),
	answer: optStr("record_decision: the user's answer"),
});
const WorkflowParameters = Type.Object({
	mode: literals(["validate", "run", "stop"] as const),
	script: optStr("Script source (or use scriptPath)"),
	scriptPath: optStr("Path of a script file, relative to the cwd or absolute"),
	args: Type.Optional(Type.Unknown({ description: "JSON value the script reads as `args`" })),
	resume: optInt("run: replay this launch from its recorded start head; reuses its finished steps"),
});
const STEP_OPTIONS = {
	id: optStr("Stable step id (default: hash of role and prompt)"), label: optStr(), phase: optStr(),
	task: optStr("Plan task id, e.g. T1"), role: optStr("Role name (default worker)"), write: optBool("Default from the role"),
	base: optStr("Commit-ish to start from (default: integration head)"),
	schema: Type.Optional(Type.Object({}, { additionalProperties: true, description: "JSON Schema for structured output (result.data)" })),
	gate: Type.Optional(Type.Union([str(), Type.Array(str())], { description: "goal.md check ids run in the step's worktree" })),
	fresh: optBool("Ignore a recorded result and run again"), timeoutMs: optInt(), stallMs: optInt(),
	effort: Type.Optional(literals(THINKING_LEVELS, "Thinking level override for this step")),
} satisfies Record<(typeof AGENT_OPTION_KEYS)[number], TSchema>;
const StepParameters = Type.Object({ prompt: str("The step's task"), ...STEP_OPTIONS });
const IntegrateParameters = Type.Object({
	source: str("Step key or commit to integrate (a gate_failed step or its commit is refused)"),
	message: str("Commit message of the integrated task"),
	task: optStr("Plan task id"),
	checks: optCheckIds("Check ids to run before advancing (default: checks marked integrate)"),
});
const CheckParameters = Type.Object({
	checks: optCheckIds("Check ids (default: all)"),
	commit: optStr("Commit-ish (default: integration head)"),
});
const VerifyParameters = Type.Object({});
const DeliverParameters = Type.Object({
	runId: optRunId("Run to deliver, e.g. a parked one; default: the held run, else the only unfinished run"),
	mode: Type.Optional(literals(DELIVERY_MODES, "Default series")),
	curate: optBool("Let a curator regroup the series first (kept only with an identical tree)"),
});

const TOOL_BASE = { defaultActive: false, executionMode: "sequential" as const };
const reply = <D>(content: string, details: D) => ({ content: [{ type: "text" as const, text: content }], details });

function checkIds(state: RunState, ids: readonly string[] | undefined): void {
	const known = new Set(state.goal?.checks.map((check) => check.id));
	const unknown = (ids ?? []).filter((id) => !known.has(id));
	if (unknown.length) throw new Error(`Unknown check id(s): ${unknown.join(", ")}. goal.md declares: ${[...known].join(", ") || "none"}.`);
}

function scriptSource(ctx: ExtensionContext, params: { script?: string; scriptPath?: string }): string {
	if ((params.script === undefined) === (params.scriptPath === undefined)) throw new Error("Pass exactly one of script or scriptPath.");
	if (params.script !== undefined) return params.script;
	const path = resolve(ctx.cwd, params.scriptPath!);
	try { return readFileSync(path, "utf8"); }
	catch (error) { throw new Error(`Cannot read script ${path}: ${errorMessage(error)}`); }
}

const grantFor = (held: Held): StandingApproval | undefined => standingGrant(held.vcs.commonDir());

async function approveGoal(herder: Herder, s: Session, held: Held, ctx: ExtensionContext, signal: AbortSignal, report: StatusReport) {
	const state = held.run.state();
	if (isFinished(state)) throw new Error(`Herder run ${held.runId} is ${state.status}.`);
	const grant = grantFor(held);
	if (!grant && !ctx.hasUI) throw new Error("approve_goal needs an interactive session (TUI or RPC) so the user can confirm the goal; it cannot be approved here.");
	const source = readFileSync(held.run.paths.goal, "utf8");
	let goal;
	try {
		goal = parseGoal(source);
	} catch (error) {
		if (!(error instanceof GoalError)) throw error;
		return reply(`goal.md is not valid yet; fix these problems and call approve_goal again:\n${error.problems.map((p) => `- ${p}`).join("\n")}`, { approved: false, problems: error.problems });
	}
	const sha256 = hashGoal(source);
	if (state.goal) {
		if (state.goal.sha256 === sha256) return reply("The goal is already approved.", { approved: true, sha256 });
		throw new Error("The goal is already approved and frozen, but goal.md changed since. Restore the approved text; a different goal needs a new run.");
	}
	const finalize = (event: JournalInput<GoalApprovedEvent>, text: string, details: Record<string, unknown>) => {
		held.run.journal.append(event);
		held.run.renderProgress(planTasks(held.run));
		herder.refresh(s);
		return reply(text, details);
	};
	if (grant) {
		const blocked = goal.checks.flatMap((spec) => {
			const reason = blockedCheckCommand(spec.command, held.run.paths.worktrees, grant);
			return reason ? [{ id: spec.id, command: spec.command, reason }] : [];
		});
		if (blocked.length) {
			return reply(
				`Standing approval refused: goal.md contains check command(s) disallowed by self-driving mode:\n${blocked.map((b) => `- check ${b.id}: ${b.reason}`).join("\n")}\nRevise ## Checks in goal.md and call approve_goal again.`,
				{ approved: false, blocked: true, grant: grant.id, blockedChecks: blocked },
			);
		}
		return finalize(
			{ t: "goal.approved", sha256, checks: goal.checks, approvedBy: "standing", authorization: grant.text, grant: grant.id },
			`Goal approved under the user's standing authorization (self-driving mode), without asking (${goal.criteria.length} criteria, ${goal.checks.length} checks). Delivery still waits for the user: never call herder_deliver; once verified, leave the run parked. Next: write plan.md (${held.run.paths.plan}) with task lines, then orchestrate.`,
			{ approved: true, sha256, checks: goal.checks, approvedBy: "standing", grant: grant.id },
		);
	}
	report("awaiting goal approval");
	const review = await reviewGoal(ctx, `Approve Herder goal: ${goal.title}`, source, "The goal is frozen once approved.", signal);
	if (held.closing || isFinished(held.run.state())) throw new Error(`Herder run ${held.runId} is being stopped.`);
	if (review === undefined) return reply("The approval dialog was closed without an answer; goal.md is unchanged. Do not revise it: ask the user to confirm again, then call approve_goal again.", { approved: false, dismissed: true });
	if (review.choice !== "approve") {
		return review.note
			? reply(`The user did not approve the goal: ${review.note}. Revise goal.md accordingly and call approve_goal again.`, { approved: false, note: review.note })
			: reply("The user did not approve the goal. Ask what to change, revise goal.md, and call approve_goal again.", { approved: false });
	}
	if (hashGoal(readFileSync(held.run.paths.goal, "utf8")) !== sha256) throw new Error("goal.md changed while the user was reviewing it; call approve_goal again.");
	return finalize(
		{ t: "goal.approved", sha256, checks: goal.checks, approvedBy: "user" },
		`Goal approved (${goal.criteria.length} criteria, ${goal.checks.length} checks). Next: write plan.md (${held.run.paths.plan}) with task lines, then orchestrate.`,
		{ approved: true, sha256, checks: goal.checks },
	);
}

const standingMayAbort = (held: Held, state: RunState, grant: StandingApproval): boolean =>
	state.goal?.event.approvedBy === "standing" || sinceGrant(grant, held.run.journal.read().find((e) => e.t === "run.started")?.at);

async function abortRun(herder: Herder, s: Session, held: Held, ctx: ExtensionContext, signal: AbortSignal | undefined) {
	const state = held.run.state();
	if (isFinished(state)) throw new Error(`Herder run ${held.runId} is ${state.status}.`);
	const grant = grantFor(held);
	if (grant) {
		if (!standingMayAbort(held, state, grant)) throw new Error(`Herder run ${held.runId} predates the user's standing authorization (self-driving mode) and its goal was not approved under it, so abandoning it needs the user, who is away: leave the run as it is; they can abort it with /herder abort ${held.runId}.`);
		const { runId, warning } = await herder.abort(s, held.runId, `aborted under the user's standing authorization (grant ${grant.id})`);
		return reply(`Abandoned Herder run ${runId} under the user's standing authorization (self-driving mode), without asking.${warning ? ` Warning: ${warning}` : ""}`, { runId, aborted: true, grant: grant.id, ...(warning ? { warning } : {}) });
	}
	if (!ctx.hasUI) throw new Error("abort needs an interactive session (TUI or RPC) so the user can confirm abandoning the run; it cannot be aborted here.");
	const summary = describeRun(held.run, state, planTasks(held.run), {
		lock: readLock(held.run.paths.lock), sessionId: herder.lockId(s),
		launch: s.held?.runId === held.runId ? s.held.launch?.launch : undefined, now: herder.now(),
	});
	const title = `Abort Herder run ${held.runId}${state.title ? `: ${state.title}` : ""}?`;
	const body = `${summary}\n\nAborting stops the run, marks it abandoned, and removes its refs/herder/${held.runId}/ refs and worktrees.`;
	const answer = await herder.op(s, held, signal, async (combined) => {
		const confirmed = await confirmLong(ctx, title, body, combined);
		if (held.closing || isFinished(held.run.state())) throw new Error(`Herder run ${held.runId} is being stopped.`);
		return confirmed;
	}, true, "awaiting abort confirmation");
	if (answer === undefined) return reply(`The abort dialog was closed without an answer; Herder run ${held.runId} is still active.`, { runId: held.runId, aborted: false, dismissed: true });
	if (!answer) return reply(`The user did not abort Herder run ${held.runId}; the run is still active.`, { runId: held.runId, aborted: false });
	const { runId, warning } = await herder.abort(s, held.runId);
	return reply(`Abandoned Herder run ${runId}.${warning ? ` Warning: ${warning}` : ""}`, { runId, aborted: true, ...(warning ? { warning } : {}) });
}

export function registerTools(pi: ExtensionAPI, herder: Herder): void {
	const approved = (ctx: ExtensionContext, idle?: string) => {
		const s = herder.session(ctx), held = herder.current(s), state = requireApproved(held);
		if (idle) requireIdle(held, idle);
		return { s, held, state };
	};
	pi.registerTool({
		...TOOL_BASE, name: "herder_run", label: "Herder Run",
		description: "Herder run control. start: create a run for goal at HEAD, as /herder <goal> does, and return its instructions. status: show the run and unfinished runs. approve_goal: validate goal.md and ask the user to approve it (or apply their standing authorization). record_decision: journal a user decision (question, answer) made between launches. abort: stop and abandon the run after user confirmation.",
		parameters: RunParameters,
		async execute(_id, params, signal, _update, ctx) {
			const s = herder.session(ctx);
			if (params.action === "start") {
				const goal = params.goal?.trim();
				if (!goal) throw new Error("start needs the goal text.");
				const { runId, prompt } = startRun(herder, s, goal, true);
				return reply(prompt, { runId, action: "start" });
			}
			if (params.action === "status") {
				const run = herder.peek(s, params.runId);
				if (!run) return reply("No Herder runs in this repository.", { runId: undefined });
				const state = run.state();
				const unfinished = herder.unfinished(s);
				const parked = unfinished.filter((e) => isParked(e.state)).map(({ runId, state: o }) => ({ runId, title: o.title, head: o.verification!.head }));
				const otherUnfinished = unfinished.filter((e) => e.runId !== run.runId && !isParked(e.state)).map(({ runId, state: o }) => ({ runId, title: o.title, status: o.status }));
				return reply(statusReport(herder, s, params.runId, unfinished), { ...runDetails(run, state, planTasks(run)), parked, ...(otherUnfinished.length ? { otherUnfinished } : {}) });
			}
			const held = herder.select(s, params.runId);
			if (params.action === "approve_goal") return herder.op(s, held, signal, (combined, report) => approveGoal(herder, s, held, ctx, combined, report), true, "reviewing goal");
			if (params.action === "abort") return abortRun(herder, s, held, ctx, signal);
			const question = params.question?.trim();
			const answer = params.answer?.trim();
			if (!question || !answer) throw new Error("record_decision needs a question and an answer.");
			if (isFinished(held.run.state())) throw new Error(`Herder run ${held.runId} is finished.`);
			held.run.journal.append({ t: "decision.recorded", question, answer });
			held.run.renderProgress(planTasks(held.run));
			return reply("Decision recorded.", { runId: held.runId, question, answer });
		},
	});

	pi.registerTool({
		...TOOL_BASE, name: "herder_workflow", label: "Herder Workflow",
		description: "Herder workflow scripts. validate: compile and dry-run a script without agents. run: launch it in the background; returns the launch number at once and a follow-up message reports the result (do not poll). stop: stop the running launch. Requires an approved goal.",
		parameters: WorkflowParameters,
		async execute(_id, params, _signal, _update, ctx) {
			const s = herder.session(ctx), held = herder.current(s);
			if (params.mode === "stop") {
				const launch = held.launch;
				if (!launch) throw new Error("No launch is running.");
				const outcome = await launch.stop("stopped by the main model", herder.stopWaitMs, "if-settled");
				if (!outcome) return reply(`Launch ${launch.launch} is stopping; a follow-up message will report its outcome.`, { launch: launch.launch, status: "stopping" });
				herder.settle(s, held);
				return reply(`Launch ${outcome.launch} ${outcome.status}: ${outcome.reused} reused, ${outcome.changed} changed, ${outcome.new} new.${outcome.error ? ` ${outcome.error}` : ""}`, outcome);
			}
			const state = requireApproved(held);
			const source = scriptSource(ctx, params);
			if (params.mode === "validate") {
				const runtime = herder.runtime(s, held);
				const report = await validateScript(source, { roles: runtime.roles(), readOnlyRoles: runtime.readOnlyRoles(), checks: state.goal!.checks.map((c) => c.id), args: params.args });
				const problems = report.problems.map((p) => `- ${p.severity}${p.line ? ` at line ${p.line}${p.column ? `:${p.column}` : ""}` : ""}: ${p.message}`);
				return reply([report.ok ? "Script is valid." : "Script has errors.", ...problems, `Dry run: ${report.agentCalls} agent() and ${report.integrateCalls} integrate() calls. ${report.note}`].join("\n"), report);
			}
			if (params.resume !== undefined && !state.launches.has(params.resume)) throw new Error(`Launch ${params.resume} does not exist in run ${held.runId}.`);
			const launch = await herder.launch(s, held, { source, args: params.args, resume: params.resume });
			return reply(`Launch ${launch} started in the background${params.resume ? ` (resuming launch ${params.resume})` : ""}. A follow-up message will report its result; do not poll.`, { runId: held.runId, launch });
		},
	});

	pi.registerTool({
		...TOOL_BASE, name: "herder_step", label: "Herder Step",
		description: "Run one Herder agent() step directly, in its own worktree (for runs that need no script). Writing steps return a commit to pass to herder_integrate. Requires an approved goal.",
		parameters: StepParameters,
		async execute(_id, params, signal, _update, ctx) {
			const { s, held, state } = approved(ctx, "A direct step");
			const { prompt, ...rest } = params;
			checkIds(state, typeof rest.gate === "string" ? [rest.gate] : rest.gate);
			const opts = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as AgentOptions;
			const result = await herder.op(s, held, signal, (combined) => herder.runtime(s, held).step(prompt, opts, combined));
			herder.refresh(s);
			return reply(describeStep(result), result);
		},
	});

	pi.registerTool({
		...TOOL_BASE, name: "herder_integrate", label: "Herder Integrate",
		description: "Integrate a step's commit onto the run's integration line (one commit per task). A gate_failed step is refused. Runs integration checks first; conflicts and failing checks are returned, the head does not move. Requires an approved goal.",
		parameters: IntegrateParameters,
		async execute(_id, params, signal, _update, ctx) {
			const { s, held, state } = approved(ctx, "A direct integration");
			checkIds(state, params.checks);
			const step = state.steps.get(params.source);
			if (step?.status === "gate_failed") {
				const record = step.completed?.commit ? findGateFailedCommit(state, step.completed.commit) : undefined;
				const failed = record?.failedChecks.length ? record.failedChecks : failedCheckIds(step.completed?.checks);
				throw gateFailedError(params.source, failed, step.completed?.commit);
			}
			if (step && !step.completed?.commit) throw new Error(`Step ${params.source} has no commit to integrate (status ${step.status}).`);
			const source = step?.completed?.commit ?? params.source;
			if (state.gateFailedCommits.size > 0) {
				let resolved = source;
				try { resolved = held.vcs.resolve(source); } catch {}
				const refused = findGateFailedCommit(state, resolved) ?? findGateFailedCommit(state, source);
				if (refused) throw gateFailedError(refused.key, refused.failedChecks, refused.commit);
			}
			const opts = { message: params.message, ...(params.task ? { task: params.task } : {}), ...(params.checks ? { checks: params.checks } : {}) };
			const result = await herder.op(s, held, signal, (combined, report) => herder.runtime(s, held).integrate(source, opts, combined, report), false, `${params.task ? `${params.task} ` : ""}integrating`);
			herder.refresh(s);
			return reply(describeIntegration(result), result);
		},
	});

	pi.registerTool({
		...TOOL_BASE, name: "herder_check", label: "Herder Check",
		description: "Run goal.md checks at the integration head or a given commit. Requires an approved goal.",
		parameters: CheckParameters,
		async execute(_id, params, signal, _update, ctx) {
			const { s, held, state } = approved(ctx);
			checkIds(state, params.checks);
			if (held.exclusive.size) throw new Error("A check waits until the running Herder tool call finishes.");
			const request = { ...(params.checks ? { checks: params.checks } : {}), ...(params.commit ? { commit: params.commit } : {}) };
			const results = await herder.op(s, held, signal, (combined, report) => herder.runtime(s, held).check(request, combined, report), false, "checking");
			return reply(describeChecks(results), { checks: results });
		},
	});

	pi.registerTool({
		...TOOL_BASE, name: "herder_verify", label: "Herder Verify",
		description: "Verify the run at its integration head: every check, plus a fresh verifier for non-trivial runs. The runtime computes the verdict (met, not_met, blocked); gaps are appended to plan.md. Requires an approved goal.",
		parameters: VerifyParameters,
		async execute(_id, _params, signal, _update, ctx) {
			const { s, held } = approved(ctx, "Verification");
			const outcome = await herder.op(s, held, signal, (combined, report) => herder.runtime(s, held).verify(combined, report), true, "verifying");
			herder.refresh(s);
			return reply(describeVerification(outcome), outcome);
		},
	});

	pi.registerTool({
		...TOOL_BASE, name: "herder_deliver", label: "Herder Deliver",
		description: "Deliver a verified run (verdict met at the current head) to the user after their confirmation. runId picks the run, e.g. a parked one. Modes: series (default), branch, squash, uncommitted; curate regroups commits first. Interactive only; refused under a standing authorization.",
		parameters: DeliverParameters,
		async execute(_id, params, signal, _update, ctx) {
			const s = herder.session(ctx);
			const grant = herder.standing(s);
			if (grant) throw new Error(`herder_deliver is refused under the user's standing authorization (self-driving mode, grant ${grant.id}): the user is away and delivery waits for them. Leave the verified run parked and report it; they deliver it with /herder deliver <runId> when they return.`);
			if (!ctx.hasUI) throw new Error("herder_deliver needs an interactive session (TUI or RPC) so the user can confirm delivery.");
			const held = herder.select(s, params.runId);
			const outcome = await herder.deliver(s, held, { mode: (params.mode ?? "series") as DeliveryMode, ...(params.curate ? { curate: true } : {}) }, signal);
			return reply(describeDelivery(outcome), outcome);
		},
	});
}
