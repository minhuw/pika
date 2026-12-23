import type { OrchestrationKernel } from "../kernel.ts";
import type { IntegrationCandidate } from "./engine.ts";

/** Details of a pending Foreman integration review, safe to expose in status output and follow-up messages. */
export interface PendingReviewInfo {
	runId: string;
	launch: number;
	commit: string;
	parent: string;
	source: string;
	task?: string;
	checks: { id: string; passed: boolean }[];
}

/** A live launch integration parked until the main agent reviews it or its launch/run is cancelled. */
export interface PendingForemanReview {
	readonly info: PendingReviewInfo;
	accept(): void;
	cancel(error: Error): void;
}

/** Foreman is active only while this session has an explicit approved pool (Arena included). */
export function isForemanActive(kernel: OrchestrationKernel, sessionId: string): boolean {
	return kernel.getForemanPool(sessionId) !== undefined;
}

export function requireReviewSummary(review: string | undefined, what: string): void {
	if (!review?.trim()) {
		throw new Error(
			`${what} in Foreman mode requires a nonblank review summary from your personal inspection of the diff and checks.`,
		);
	}
}

export function pendingReviewInfo(runId: string, launch: number, candidate: IntegrationCandidate): PendingReviewInfo {
	return {
		runId,
		launch,
		commit: candidate.commit,
		parent: candidate.from,
		source: candidate.source,
		...(candidate.task !== undefined ? { task: candidate.task } : {}),
		checks: candidate.checks.map((check) => ({ id: check.id, passed: check.passed })),
	};
}

export function foremanStepGuidance(integrationHead: string, commit: string): string {
	return [
		`For Foreman review, personally inspect git diff ${integrationHead}...${commit} and run relevant checks with herder { action: "launch", checksOnly: true, commit: "${commit}" }.`,
		'Include your findings in the review field of herder { action: "integrate", source, message, review }.',
	].join("\n");
}

function checksText(info: PendingReviewInfo): string {
	return info.checks.length ? info.checks.map((check) => `${check.id} ${check.passed ? "passed" : "failed"}`).join(", ") : "none";
}

export function pendingReviewLines(info: PendingReviewInfo): string[] {
	const task = info.task ? `, task ${info.task}` : "";
	return [
		`Pending Foreman review for run ${info.runId}, launch ${info.launch}${task}.`,
		`Candidate ${info.commit} integrates source ${info.source} onto parent ${info.parent}.`,
		`Integration checks · ${checksText(info)}`,
		`Personally inspect git diff ${info.parent}...${info.commit} and run relevant checks with herder { action: "launch", checksOnly: true, commit: "${info.commit}" }.`,
		`If it passes your review, resume this integration with herder { action: "review", commit: "${info.commit}", review: "<your findings and validation>" }.`,
		'If it needs changes, stop the launch with herder { action: "launch", stop: true }, fix the issue, and relaunch.',
	];
}
