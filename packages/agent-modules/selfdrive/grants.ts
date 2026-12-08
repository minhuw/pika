// selfdrive's side of the standing-approval contract via the shared runtime-registry.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { getOrCreateStandingApprovalRegistry, type StandingApproval, type StandingApprovalRegistry } from "../runtime-registry.ts";

export type { StandingApproval };
export const standingRegistry = (): StandingApprovalRegistry => getOrCreateStandingApprovalRegistry();
export const grants = (): StandingApproval[] => [...standingRegistry().grants.values()];

const real = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };

export function repositoryOf(cwd: string): { commonDir: string; toplevel: string } | undefined {
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim();
	try {
		const [gitDir, common, top] = git("rev-parse", "--absolute-git-dir", "--git-common-dir", "--show-toplevel").split("\n");
		if (!gitDir || !common || !top) return undefined;
		const commonDir = real(isAbsolute(common) ? common : resolve(cwd, common));
		if (real(gitDir) === commonDir) return { commonDir, toplevel: real(top) };
		const main = /^worktree (.+)$/m.exec(git("worktree", "list", "--porcelain"))?.[1];
		return { commonDir, toplevel: real(main ?? dirname(commonDir)) };
	} catch { return undefined; }
}

export function publishGrant(grant: StandingApproval): void { standingRegistry().grants.set(grant.id, grant); }
export function withdrawGrant(id: string): void { standingRegistry().grants.delete(id); }
