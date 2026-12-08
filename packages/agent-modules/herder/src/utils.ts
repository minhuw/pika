import { readFileSync } from "node:fs";
import { integrationRef } from "./run/paths.ts";
import type { CheckResult, CheckSpec, Vcs } from "./types.ts";

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const shortSha = (sha: string | undefined, fallback = "—"): string => (sha ? sha.slice(0, 12) : fallback);
export const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
export const collapseSpace = (text: string): string => text.replace(/\s+/g, " ").trim();
export const sanitizeInline = (text: string, max: number): string =>
	clip(collapseSpace(text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")), max);
export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
export const readTextOrEmpty = (path: string): string => {
	try { return readFileSync(path, "utf8"); } catch { return ""; }
};
export const failedCheckIds = (checks: readonly CheckResult[] | undefined): string[] =>
	(checks ?? []).filter((check) => !check.passed).map((check) => check.id);
export const isFinishedStatus = (status: string): boolean =>
	status === "delivered" || status === "abandoned" || status === "failed";
export const cleanupWarning = (runId: string, error: unknown): string =>
	`cleanup failed (refs/herder/${runId}/ or the run's worktrees may remain): ${errorMessage(error)}`;
export const requireIntegrationHead = (vcs: Vcs, runId: string, message = `run ${runId} has no integration ref`): string => {
	const head = vcs.readRef(integrationRef(runId));
	if (!head) throw new Error(message);
	return head;
};
export const lockAgeSeconds = (heartbeatAt: string, now: Date, clampZero = false): number => {
	const age = Math.round((now.getTime() - Date.parse(heartbeatAt)) / 1000);
	return clampZero ? Math.max(0, age) : age;
};
export function combineSignals(a: AbortSignal, b?: AbortSignal): AbortSignal;
export function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined;
export function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
	return a && b ? AbortSignal.any([a, b]) : (a ?? b);
}
export async function raceTimeout<T, F>(promise: Promise<T>, ms: number, onTimeout: F, unref = true): Promise<T | F> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<F>((resolve) => {
		timer = setTimeout(resolve, ms, onTimeout);
		if (unref) timer.unref?.();
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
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
