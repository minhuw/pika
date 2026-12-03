// selfdrive's side of the standing-approval contract: it publishes a grant while self-driving mode is on, and Herder
// reads it via the shared runtime-registry contract.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import {
	getOrCreateStandingApprovalRegistry,
	type StandingApproval,
	type StandingApprovalRegistry,
} from "../runtime-registry.ts";

export type { StandingApproval };

/** The process-global registry; whoever reads it first creates it. */
export const standingRegistry = (): StandingApprovalRegistry => getOrCreateStandingApprovalRegistry();

/** Every grant in this process. */
export const grants = (): StandingApproval[] => [...standingRegistry().grants.values()];

const real = (path: string): string => {
	try { return realpathSync(path); } catch { return resolve(path); }
};

/** The repository of `cwd`: its git common dir and the main worktree's top level, realpath'd; undefined outside git. */
export function repositoryOf(cwd: string): { commonDir: string; toplevel: string } | undefined {
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim();
	try {
		const [gitDir, common, top] = git("rev-parse", "--absolute-git-dir", "--git-common-dir", "--show-toplevel").split("\n");
		if (!gitDir || !common || !top) return undefined;
		const commonDir = real(isAbsolute(common) ? common : resolve(cwd, common));
		// In the main worktree (also a submodule's or a --separate-git-dir checkout, whose common dir is not
		// `<toplevel>/.git`) its own top level; in a linked worktree the main one, listed first.
		if (real(gitDir) === commonDir) return { commonDir, toplevel: real(top) };
		const main = /^worktree (.+)$/m.exec(git("worktree", "list", "--porcelain"))?.[1];
		return { commonDir, toplevel: real(main ?? dirname(commonDir)) };
	} catch {
		return undefined;
	}
}

export function publishGrant(grant: StandingApproval): void {
	standingRegistry().grants.set(grant.id, grant);
}

export function withdrawGrant(id: string): void {
	standingRegistry().grants.delete(id);
}
