// Regression tests for selfdrive's child-session guard hook (`Symbol.for("pi-extensions.child-session-hooks")`).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ExtensionFactory, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { publishGrant, repositoryOf, standingRegistry, withdrawGrant, type StandingApproval } from "../grants.ts";
import selfdriveExtension, { CHILD_SESSION_HOOKS, type ChildSessionHook } from "../index.ts";
import { git, initGitRepo, scopeAgentDir, startChildSession as bootChildSession, startSelfdriveSession, type GuardSessionHarness } from "./support/session-harness.ts";

let root: string;
let repo: string;
let worktree: string;
let grant: StandingApproval;
let restoreAgentDir: (() => void) | undefined;
const disposables: { dispose(): Promise<void> | void }[] = [];
type ToolArgs = Parameters<typeof fauxToolCall>[1];

const registeredSelfdriveHooks = (): ChildSessionHook[] => {
	const hooks = (globalThis as Record<symbol, unknown>)[CHILD_SESSION_HOOKS];
	return hooks instanceof Set ? [...(hooks as Set<ChildSessionHook>)].filter((h) => h?.name === "selfdrive") : [];
};
const startParentSession = async (cwd = repo) => {
	const h = await startSelfdriveSession({
		cwd, agentDir: join(root, "agent"), api: `selfdrive-parent-${Math.random()}`, provider: "selfdrive-parent",
		noExtensions: true, bindAsChild: true, extensionFactories: [selfdriveExtension],
	});
	disposables.push(h);
	return h;
};
const startChildSession = async (options: { cwd: string; extraFactories?: (ExtensionFactory | InlineExtension)[]; linkParentId?: string }) => {
	const h = await bootChildSession({ ...options, agentDir: join(root, "agent") });
	disposables.push(h);
	return h;
};
async function callTool(child: GuardSessionHarness, tool: string, args: ToolArgs, prompt: string) {
	child.faux.setResponses([fauxAssistantMessage([fauxToolCall(tool, args)]), fauxAssistantMessage("done")]);
	await child.session.prompt(prompt);
	return child.toolResults().at(-1);
}

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-selfdrive-child-guard-")));
	restoreAgentDir = scopeAgentDir(join(root, "agent"));
	mkdirSync(join(root, "agent"), { recursive: true });
	repo = join(root, "repo");
	initGitRepo(repo, { "src/a.ts": "export const a = 1;\n" });
	const repository = repositoryOf(repo)!;
	worktree = join(repository.commonDir, "herder", "worktrees", "run-1", "rw-0");
	mkdirSync(join(repository.commonDir, "herder", "worktrees", "run-1"), { recursive: true });
	git(repo, "worktree", "add", "-q", "--detach", worktree, "HEAD");
	grant = { id: "granting-session", ...repository, text: "Self-driving mode, granted by the user.", since: new Date().toISOString() };
});
afterEach(async () => { for (const item of disposables.splice(0).reverse()) await item.dispose(); standingRegistry().grants.clear(); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); restoreAgentDir?.(); });

describe("selfdrive child-session guard hook", () => {
	it("enforces the guard in a noExtensions child session while allowing Herder worktree writes", async () => {
		expect(registeredSelfdriveHooks()).toEqual([]);
		const parent = await startParentSession();
		expect(registeredSelfdriveHooks().map((h) => h.name)).toEqual(["selfdrive"]);
		const child = await startChildSession({ cwd: worktree, linkParentId: parent.session.sessionId });
		const [checkoutFile, worktreeFile] = [join(repo, "src", "a.ts"), join(worktree, "src", "allowed.ts")];
		publishGrant({ ...grant, id: parent.session.sessionId });

		expect(await callTool(child, "bash", { command: "git push origin HEAD" }, "push changes"))
			.toEqual({ isError: true, text: expect.stringContaining("Blocked by self-driving mode: git push leaves this machine") });
		expect(await callTool(child, "edit", { path: checkoutFile, oldText: "a = 1", newText: "a = 2" }, "edit user checkout"))
			.toEqual({ isError: true, text: expect.stringContaining(`Blocked by self-driving mode: edit ${checkoutFile} would change your user's checkout.`) });
		expect(readFileSync(checkoutFile, "utf8")).toBe("export const a = 1;\n");
		expect((await callTool(child, "write", { path: worktreeFile, content: "export const ok = true;\n" }, "write inside herder worktree"))?.isError).toBe(false);
		expect([existsSync(worktreeFile), readFileSync(worktreeFile, "utf8")]).toEqual([true, "export const ok = true;\n"]);
		await child.dispose();
		expect(registeredSelfdriveHooks()).toHaveLength(1);
		await parent.dispose();
		expect(registeredSelfdriveHooks()).toEqual([]);
	});

	it("ref-counts multiple parent sessions and cleans up on the last shutdown", async () => {
		const [parentA, parentB] = [await startParentSession(), await startParentSession()];
		expect(registeredSelfdriveHooks()).toHaveLength(1);
		await parentA.dispose();
		expect(registeredSelfdriveHooks()).toHaveLength(1);
		await parentB.dispose();
		expect(registeredSelfdriveHooks()).toEqual([]);
	});

	it("deduplicates when a child loads selfdrive both normally and via CHILD_SESSION_HOOKS", async () => {
		const parent = await startParentSession();
		const child = await startChildSession({ cwd: repo, extraFactories: [selfdriveExtension], linkParentId: parent.session.sessionId });
		expect(child.extensions).toHaveLength(3);
		expect(child.extensions.reduce((n, ext) => n + (ext.handlers.get("tool_call")?.length ?? 0), 0)).toBe(1);
		publishGrant({ ...grant, id: parent.session.sessionId });
		const checkoutFile = join(repo, "src", "a.ts");
		expect(await callTool(child, "edit", { path: checkoutFile, oldText: "a = 1", newText: "a = 9" }, "try edit"))
			.toEqual({ isError: true, text: expect.stringContaining(`Blocked by self-driving mode: edit ${checkoutFile} would change your user's checkout.`) });
		expect(readFileSync(checkoutFile, "utf8")).toBe("export const a = 1;\n");
		withdrawGrant(parent.session.sessionId);
		await child.dispose();
		expect(registeredSelfdriveHooks()).toHaveLength(1);
		await parent.dispose();
		expect(registeredSelfdriveHooks()).toEqual([]);
	});
});
