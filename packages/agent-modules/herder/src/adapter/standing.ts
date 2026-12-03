// Herder's side of the standing-approval contract: selfdrive publishes grants while self-driving mode is on, Herder
// reads them via the shared runtime-registry contract.
import { realpathSync } from "node:fs";
import {
	getOrCreateStandingApprovalRegistry,
	RUNTIME_REGISTRY_KEYS,
	type StandingApproval,
	type StandingApprovalRegistry,
} from "../../../runtime-registry.ts";

export const STANDING_APPROVAL_KEY = RUNTIME_REGISTRY_KEYS.standingApproval;
export type { StandingApproval };

/** The process-global registry; whoever reads it first creates it. */
export const standingRegistry = (): StandingApprovalRegistry => getOrCreateStandingApprovalRegistry();

/** Whether any grant exists, so callers can skip git when none does (creates the registry on first read). */
export const hasStandingGrants = (): boolean => standingRegistry().grants.size > 0;

const real = (path: string) => {
	try { return realpathSync(path); } catch { return path; }
};

const wellFormed = (grant: unknown): grant is StandingApproval => {
	const value = grant as Partial<StandingApproval> | null;
	return typeof value === "object" && value !== null && [value.id, value.commonDir, value.text, value.since].every((field) => typeof field === "string" && field.length > 0);
};

/** The grant covering the repository whose git common dir is `commonDir` (compared by realpath), or undefined. */
export function standingGrant(commonDir: string): StandingApproval | undefined {
	if (!hasStandingGrants()) return undefined;
	const target = real(commonDir);
	for (const grant of standingRegistry().grants.values()) {
		if (wellFormed(grant) && real(grant.commonDir) === target) return grant;
	}
	return undefined;
}

/** Whether `iso` (a run's creation time) is at or after the grant's `since`; unparsable times are not. */
export function sinceGrant(grant: StandingApproval, iso: string | undefined): boolean {
	const at = iso === undefined ? Number.NaN : Date.parse(iso);
	const since = Date.parse(grant.since);
	return Number.isFinite(at) && Number.isFinite(since) && at >= since;
}

function checkWith(grant: StandingApproval, command: string, cwd: string): string | undefined {
	if (typeof grant.checkCommand !== "function") return undefined;
	try {
		const reason = grant.checkCommand(command, cwd);
		return typeof reason === "string" && reason.length > 0 ? reason : undefined;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return `Blocked by self-driving mode: command guard failed (${message})`;
	}
}

/**
 * Validates a check command against selfdrive's command guard via the standing-approval contract.
 * When `grant` is given, evaluates that grant; otherwise evaluates every well-formed active grant in the process.
 */
export function blockedCheckCommand(command: string, cwd: string, grant?: StandingApproval): string | undefined {
	if (grant !== undefined) return checkWith(grant, command, cwd);
	if (!hasStandingGrants()) return undefined;
	for (const active of standingRegistry().grants.values()) {
		if (!wellFormed(active)) continue;
		const reason = checkWith(active, command, cwd);
		if (reason) return reason;
	}
	return undefined;
}

/** One line for prompts that prime the model while a grant covers the repository. */
export const STANDING_NOTE = "A standing authorization from the user is in effect for this repository (self-driving mode): follow the skill's Standing approval rules. Ask the user nothing (write your assumptions into goal.md or record them with record_decision), and never call herder_deliver: leave verified runs parked for the user.";
