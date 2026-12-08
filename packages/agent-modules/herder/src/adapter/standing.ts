import { realpathSync } from "node:fs";
import {
	getOrCreateStandingApprovalRegistry, RUNTIME_REGISTRY_KEYS, type StandingApproval, type StandingApprovalRegistry,
} from "../../../runtime-registry.ts";
import { errorMessage } from "../utils.ts";

export const STANDING_APPROVAL_KEY = RUNTIME_REGISTRY_KEYS.standingApproval;
export type { StandingApproval };

export const standingRegistry = (): StandingApprovalRegistry => getOrCreateStandingApprovalRegistry();
export const hasStandingGrants = (): boolean => standingRegistry().grants.size > 0;
const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
const wellFormed = (grant: unknown): grant is StandingApproval => {
	const v = grant as Partial<StandingApproval> | null;
	return typeof v === "object" && v !== null && [v.id, v.commonDir, v.text, v.since].every((f) => typeof f === "string" && f.length > 0);
};

export function standingGrant(commonDir: string): StandingApproval | undefined {
	if (!hasStandingGrants()) return undefined;
	const target = real(commonDir);
	for (const grant of standingRegistry().grants.values()) if (wellFormed(grant) && real(grant.commonDir) === target) return grant;
	return undefined;
}

export function sinceGrant(grant: StandingApproval, iso: string | undefined): boolean {
	const at = iso === undefined ? Number.NaN : Date.parse(iso), since = Date.parse(grant.since);
	return Number.isFinite(at) && Number.isFinite(since) && at >= since;
}

function checkWith(grant: StandingApproval, command: string, cwd: string): string | undefined {
	if (typeof grant.checkCommand !== "function") return undefined;
	try {
		const reason = grant.checkCommand(command, cwd);
		return typeof reason === "string" && reason.length > 0 ? reason : undefined;
	} catch (error) {
		return `Blocked by self-driving mode: command guard failed (${errorMessage(error)})`;
	}
}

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

export const STANDING_NOTE = "A standing authorization from the user is in effect for this repository (self-driving mode): follow the skill's Standing approval rules. Ask the user nothing (write your assumptions into goal.md or record them with record_decision), and never call herder_deliver: leave verified runs parked for the user.";
