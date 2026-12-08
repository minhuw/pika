import type { CheckResult } from "../types.ts";
import { collapseSpace, failedCheckIds, shortSha } from "../utils.ts";
import type { HistoryEvent, RunState, TaskRecord } from "./fold.ts";

const cell = (text: string) => collapseSpace(text).replace(/\|/g, "\\|") || "—";
const checksSummary = (checks: readonly CheckResult[] | undefined) => {
	if (!checks?.length) return "";
	const failed = failedCheckIds(checks);
	return failed.length ? `; checks failed: ${failed.join(", ")}` : `; ${checks.length} check(s) passed`;
};
const sessionSummary = (sessionId: string | undefined) => (sessionId ? `; session ${sessionId}` : "");

function describe(e: HistoryEvent): string {
	switch (e.t) {
		case "script.settled": return `launch ${e.launch} ${e.status} (reused ${e.reused}, changed ${e.changed}, new ${e.new})${e.error ? `: ${collapseSpace(e.error)}` : ""}`;
		case "step.completed": return `step \`${e.key}\` ${e.status}${e.commit ? ` at ${shortSha(e.commit)}` : ""}${checksSummary(e.checks)}${e.warning ? `; warning: ${collapseSpace(e.warning)}` : ""}${sessionSummary(e.sessionId)}`;
		case "step.failed": return `step \`${e.key}\` attempt ${e.attempt} ${e.final ? "failed" : "failed (will retry)"}: ${e.errorClass}: ${collapseSpace(e.message)}${sessionSummary(e.sessionId)}`;
		case "check.completed": return `check \`${e.checkId}\` ${e.exitCode === 0 && !e.timedOut ? "passed" : e.timedOut ? "timed out" : `failed (exit ${e.exitCode})`} at ${shortSha(e.commit)}${e.purpose ? ` (${e.purpose})` : ""}`;
		case "integrate.completed": return `integrated ${shortSha(e.source)}${e.task ? ` for ${e.task}` : ""} → ${shortSha(e.head)}: ${collapseSpace(e.message)}`;
		case "integrate.failed": return `integration of ${shortSha(e.source)}${e.task ? ` for ${e.task}` : ""} failed: ${e.reason}${e.conflicts?.length ? ` (${e.conflicts.join(", ")})` : ""}${checksSummary(e.checks)}`;
		case "verify.completed": return `verification ${e.verdict} at ${shortSha(e.head)}${e.verifierRan ? " (verifier ran)" : ""}`;
		case "decision.recorded": return `decision: ${collapseSpace(e.question)} → ${collapseSpace(e.answer)}`;
		case "delivery.completed": return `delivered (${e.mode}) to ${e.target} at ${shortSha(e.tip)}, ${e.commits.length} commit(s)`;
		case "run.finished": return `run ${e.status}: ${collapseSpace(e.reason)}`;
	}
}

export function renderProgress(state: RunState, tasks?: ReadonlyArray<{ id: string; text: string }>): string {
	const v = state.verification;
	const lines = [
		`# Herder run ${state.runId ?? "—"}${state.title ? `: ${collapseSpace(state.title)}` : ""}`, "",
		`- Status: ${state.status}`,
		`- Verdict: ${v ? `${v.verdict} at ${shortSha(v.head)}` : "not verified"}`,
		`- Base: ${shortSha(state.base)}`, `- Integration head: ${shortSha(state.integrationHead)}`,
		`- Launches: ${state.launches.size}`, "", "## Tasks", "",
	];
	const rows: Array<{ id: string; text?: string; record?: TaskRecord }> = (tasks ?? []).map((t) => ({ id: t.id, text: t.text, record: state.tasks.get(t.id) }));
	for (const record of state.tasks.values()) if (!rows.some((r) => r.id === record.id)) rows.push({ id: record.id, record });
	if (rows.length) {
		lines.push("| Task | Status | Last step | Integrated commit |", "| --- | --- | --- | --- |");
		for (const { id, text, record } of rows) {
			lines.push(`| ${cell(text ? `${id} ${text}` : id)} | ${record?.status ?? "pending"} | ${cell(record?.lastStep ?? "")} | ${shortSha(record?.integratedCommit)} |`);
		}
	} else lines.push("No tasks yet.");
	lines.push("", "## History", "");
	if (state.history.length) state.history.forEach((event, i) => lines.push(`${i + 1}. ${event.at} ${describe(event)}`));
	else lines.push("Nothing has settled yet.");
	return `${lines.join("\n")}\n`;
}
