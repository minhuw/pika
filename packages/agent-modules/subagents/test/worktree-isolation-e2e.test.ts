import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setWorktreeIsolationEnabled } from "../src/worktree.js";
import { agentCall, agentToolResults, type FauxReply, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";
import { firstUserText, gitExec, initGitRepo, toolResultTexts, writeSubagentsSettings } from "./helpers/suite-b-fixtures.js";

vi.setConfig({ testTimeout: 30_000 });

const MARKER_FILE = "agent-work.txt";
const CHILD_MARKER = "CHILD-EDITED-ITS-TREE";
const CHILD_PROMPT = "Create the marker file.";
const git = (cwd: string, ...args: string[]) => gitExec(cwd, args).trim();

function respondSpawning(isolation: "worktree" | undefined): (context: Context) => FauxReply {
	return (context) => {
		const results = toolResultTexts(context);
		if (firstUserText(context).includes(CHILD_PROMPT)) {
			return results.some((r) => r.name === "bash") ? CHILD_MARKER : fauxToolCall("bash", { command: `echo isolated > ${MARKER_FILE}` });
		}
		const agentResults = results.filter((r) => r.name === "Agent");
		if (agentResults.length > 0) return `parent saw: ${agentResults.map((r) => r.text).join("\n")}`;
		return agentCall({ run_in_background: false, description: "worktree work", prompt: CHILD_PROMPT, ...(isolation ? { isolation } : {}) });
	};
}

describe("worktree isolation e2e (real git, real pi-mono, faux model)", () => {
	let run: PrintModeRun | undefined;
	const repos: string[] = [];

	afterEach(async () => {
		await run?.dispose();
		run = undefined;
		setWorktreeIsolationEnabled(true);
		for (const dir of repos.splice(0)) {
			try {
				git(dir, "worktree", "prune");
			} catch {}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	async function runWorktree(disableSetting = false) {
		const repo = initGitRepo({ prefix: "wt-iso-e2e-" });
		repos.push(repo);
		if (disableSetting) writeSubagentsSettings(repo, { worktreeIsolation: false });
		run = await runPrintMode({ prompt: "Delegate the work.", cwd: repo, respond: respondSpawning("worktree"), live: false });
		return { repo, result: agentToolResults(run.parentSession).join("\n") };
	}

	it("runs the child in the copy and lands its changes on a branch, not the main checkout", async () => {
		const { repo, result } = await runWorktree();
		expect(existsSync(join(repo, MARKER_FILE))).toBe(false);
		expect(result).toContain(CHILD_MARKER);
		const branch = /Changes saved to branch `(pi-agent-[^`]+)`/.exec(result)?.[1];
		expect(branch).toBeTruthy();
		expect(result).toContain(`git merge ${branch}`);
		expect(git(repo, "branch", "--list", branch!)).toContain(branch!);
		expect(git(repo, "ls-tree", "--name-only", branch!)).toContain(MARKER_FILE);
		expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
	});

	it("downgrades to the main checkout when the project set worktreeIsolation: false", async () => {
		const { repo, result } = await runWorktree(true);
		expect(result).toContain(CHILD_MARKER);
		expect(existsSync(join(repo, MARKER_FILE))).toBe(true);
		expect(git(repo, "branch", "--list", "pi-agent-*")).toBe("");
		expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
		expect(result).not.toContain("Changes saved to branch");
	});
});
