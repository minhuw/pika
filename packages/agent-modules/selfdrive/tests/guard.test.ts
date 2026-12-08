// selfdrive's tool_call guard: bash classifier table, write/edit path rules on a real git repo, and Pi session hook.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { grants, publishGrant, repositoryOf, standingRegistry, withdrawGrant, type StandingApproval } from "../grants.ts";
import { bashBlockReason, blockReason, guardRuntime, insideCheckout, reasons, registerGuard } from "../guard.ts";
import selfdriveExtension from "../index.ts";
import { git, initGitRepo, scopeAgentDir, startGuardSession, stubKeepAwake, type GuardSessionHarness } from "./support/session-harness.ts";

let root: string;
let repo: string;
let outside: string;
let alias: string;
let grant: StandingApproval;

const SESSION_MODES_KEY = Symbol.for("pi-extensions.session-modes");
const captureGuardHook = () => {
	let hook: ((event: { toolName: string; input: unknown }, ctx: { cwd: string }) => unknown) | undefined;
	registerGuard({ on: (_e: string, h: typeof hook) => void (hook = h) } as unknown as ExtensionAPI);
	return hook!;
};
function makeSeparateGitRepo(prefix: string) {
	const [r, g, wt] = [join(root, `${prefix}-repo`), join(root, `${prefix}-gitdir`), join(root, `${prefix}-wt`)];
	initGitRepo(r, { "README.md": "hi\n" }, ["--separate-git-dir", g]);
	git(r, "worktree", "add", "-q", "--detach", wt, "HEAD");
	for (const sub of [["herder", "worktrees", "w1"], ["herder", "runs", "r1"]]) mkdirSync(join(g, ...sub), { recursive: true });
	return { repo: r, gitDir: g, wt };
}
async function withMockSelfdriveHost(cwd: string, sessionId: string, args: string, fn: (published: StandingApproval) => void) {
	const keepAwake = stubKeepAwake();
	const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
	const commands = new Map<string, { handler: (a: string, ctx: unknown) => Promise<void> }>();
	const noop = () => {};
	const pi = {
		on: (e: string, h: (ev: unknown, c: unknown) => unknown) => { handlers.set(e, [...(handlers.get(e) ?? []), h]); },
		registerCommand: (n: string, cmd: { handler: (a: string, c: unknown) => Promise<void> }) => commands.set(n, cmd),
		registerTool: noop, registerMessageRenderer: noop, appendEntry: noop, sendMessage: noop,
	} as unknown as ExtensionAPI;
	const ctx = {
		mode: "rpc", hasUI: true, cwd, isIdle: () => true, hasPendingMessages: () => false,
		ui: { confirm: async () => true, notify: noop, setStatus: noop },
		sessionManager: { getSessionId: () => sessionId, getBranch: () => [], getEntries: () => [] },
	};
	try {
		selfdriveExtension(pi);
		await commands.get("selfdrive")!.handler(args, ctx);
		const published = grants().find((item) => item.id === sessionId);
		expect(published).toBeDefined();
		fn(published!);
	} finally { for (const h of handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown" }, ctx); keepAwake.restore(); }
}

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-selfdrive-guard-")));
	[repo, outside, alias] = [join(root, "repo"), join(root, "outside"), join(root, "alias")];
	mkdirSync(outside);
	initGitRepo(repo, { "src/a.ts": "export const a = 1;\n" });
	git(repo, "worktree", "add", "-q", "--detach", join(repo, "nested-wt"), "HEAD");
	for (const sub of [[".pi", "workspaces", "side"], [".pi", "agents"], [".git", "herder", "runs", "r1", "wt"], [".git", "herder", "worktrees", "w1"], ["vendor", "lib"], ["vendor", "sub"]]) {
		mkdirSync(join(repo, ...sub), { recursive: true });
	}
	git(join(repo, "vendor", "lib"), "init", "-q");
	writeFileSync(join(repo, "vendor", "sub", ".git"), "gitdir: ../../.git/modules/sub\n");
	symlinkSync(outside, join(repo, "link-out"));
	symlinkSync(repo, alias);
	grant = { id: "granting-session", ...repositoryOf(repo)!, text: "Self-driving mode, granted by the user.", since: new Date().toISOString() };
});
afterAll(() => { rmSync(root, { recursive: true, force: true }); });
afterEach(() => { standingRegistry().grants.clear(); delete (globalThis as Record<symbol, unknown>)[SESSION_MODES_KEY]; });

describe("write and edit", () => {
	const judge = (toolName: string, path: string, cwd = repo) => blockReason(toolName, { path, content: "x" }, cwd, "some-session", [grant]);

	it("publishes realpaths through repositoryOf, which the guard compares against", () => {
		expect([grant.toplevel, grant.commonDir]).toEqual([repo, join(repo, ".git")]);
	});

	it.each([
		["a relative path", "src/a.ts"], ["a new file", "src/new/deep.ts"], ["an absolute path", "REPO/README.md"],
		["an @-prefixed path", "@src/a.ts"], ["a file:// URL", "FILEURL"], ["the path through a symlink to the checkout", "ALIAS/src/a.ts"],
		["a path that climbs back in", "../repo/src/a.ts"], ["a nested repository", "vendor/lib/x.ts"], ["a submodule", "vendor/sub/x.ts"],
		[".pi/settings.json inside checkout", ".pi/settings.json"], [".pi/agents inside checkout", ".pi/agents/foo.md"],
		[".pi/pika inside checkout", ".pi/pika/project.json"], ["a sibling directory prefixed with scratch", ".pi/scratch-other/file.ts"],
		["a sibling directory prefixed with workspaces", ".pi/workspaces-other/file.ts"], [".git/config inside checkout", ".git/config"],
		[".git/hooks/pre-commit inside checkout", ".git/hooks/pre-commit"], [".git/HEAD inside checkout", ".git/HEAD"],
		[".git/refs/heads/main inside checkout", ".git/refs/heads/main"], [".git/modules/sub/config inside checkout", ".git/modules/sub/config"],
		[".git/herder/note outside worktrees/runs", ".git/herder/note"], [".git/config via checkout symlink", "ALIAS/.git/config"],
		[".git/config climbed out of a Herder worktree", ".git/herder/worktrees/w1/../../../config"], [".git directory itself", ".git"],
	])("blocks %s inside the checkout", (_name, raw) => {
		const path = raw.replace("REPO", repo).replace("ALIAS", alias).replace("FILEURL", pathToFileURL(join(repo, "src", "a.ts")).href);
		for (const tool of ["write", "edit"]) {
			const reason = judge(tool, path);
			expect(reason).toContain("Blocked by self-driving mode:");
			expect(reason).toContain("would change your user's checkout");
			expect(reason).toContain("Make the change through a Herder run or in a worktree under .pi/scratch/.");
		}
	});

	it.each([
		["the git dir, where Herder's worktrees live", ".git/herder/runs/r1/wt/src/a.ts"],
		["a Herder run artifact under .git/herder/runs/", ".git/herder/runs/r1/goal.md"],
		["a Herder worktree under .git/herder/worktrees/", ".git/herder/worktrees/w1/file.ts"],
		["a linked worktree gitdir under .git/worktrees/", ".git/worktrees/nested-wt/HEAD"],
		["a scratch directory under .pi/scratch/", ".pi/scratch/side/notes.md"], ["a new scratch file under .pi/scratch/", ".pi/scratch/ws1/file.ts"],
		["a legacy workspace under .pi/workspaces/", ".pi/workspaces/side/notes.md"], ["a new legacy workspace file under .pi/workspaces/", ".pi/workspaces/ws1/file.ts"],
		["a linked worktree inside the checkout", "nested-wt/src/a.ts"], ["a symlink that leads out of the checkout", "link-out/x.txt"],
		["another directory", "OUTSIDE/x.txt"], ["/tmp", "/tmp/selfdrive-guard-x.txt"],
	])("allows %s", (_name, raw) => {
		const path = raw.replace("OUTSIDE", outside);
		expect([judge("write", path), judge("edit", path)]).toEqual([undefined, undefined]);
	});

	it("judges a relative path against the session's cwd", () => {
		expect(judge("write", "x.txt", outside)).toBeUndefined();
		expect(judge("write", "x.txt", join(repo, "src"))).toContain("would change your user's checkout");
		expect(judge("write", "x.txt", join(repo, "nested-wt"))).toBeUndefined();
	});

	it("matches the checkout whatever the case on a case-insensitive file system", () => {
		const upper = repo.toUpperCase();
		if (existsSync(upper)) expect(judge("write", join(upper, "src", "a.ts"))).toContain("would change your user's checkout");
	});

	it("leaves other tools, blank paths, and other repositories alone", () => {
		expect([
			blockReason("read", { path: "src/a.ts" }, repo, "s", [grant]),
			blockReason("write", { path: "  " }, repo, "s", [grant]),
			blockReason("write", { path: "src/a.ts" }, repo, "s", [{ ...grant, toplevel: outside }]),
			blockReason("write", { path: "src/a.ts" }, repo, "s", []),
		]).toEqual([undefined, undefined, undefined, undefined]);
	});

	it("blocks write/edit targeting protected .git internals through separate git dirs and worktree gitdir pointers", () => {
		const { repo: sepRepo, gitDir: sepGitDir, wt: sepWorktree } = makeSeparateGitRepo("sep");
		const sepGrant: StandingApproval = { id: "sep-session", ...repositoryOf(sepRepo)!, text: "Self-driving mode, granted by the user.", since: new Date().toISOString() };
		expect([sepGrant.toplevel, sepGrant.commonDir]).toEqual([sepRepo, sepGitDir]);
		const gitTargets = [join(sepGitDir, "config"), join(sepGitDir, "hooks", "pre-commit"), join(sepGitDir, "HEAD")];
		for (const target of [...gitTargets, join(sepRepo, ".git")]) {
			for (const tool of ["write", "edit"]) expect(blockReason(tool, { path: target, content: "x" }, outside, "some-session", [sepGrant])).toContain("would change your user's checkout");
			expect(insideCheckout(target, [sepRepo])).toBe(true);
		}
		for (const target of gitTargets) expect(insideCheckout(target, [sepWorktree])).toBe(true);
		const danglingLink = join(outside, "hook-link");
		symlinkSync(join(sepGitDir, "hooks", "pre-commit"), danglingLink);
		try { expect(blockReason("write", { path: danglingLink, content: "#!/bin/sh\n" }, outside, "some-session", [sepGrant])).toContain("would change your user's checkout"); }
		finally { rmSync(danglingLink, { force: true }); }
		for (const target of [join(sepGitDir, "herder", "worktrees", "w1", "file.ts"), join(sepGitDir, "herder", "runs", "r1", "goal.md"), join(sepGitDir, "worktrees", "sep-wt", "HEAD"), join(sepWorktree, "README.md")]) {
			for (const tool of ["write", "edit"]) expect(blockReason(tool, { path: target, content: "x" }, outside, "some-session", [sepGrant])).toBeUndefined();
		}
	});

	it("blocks herder_deliver only in the granting session", () => {
		expect(blockReason("herder_deliver", {}, repo, "granting-session", [grant])).toBe(reasons.deliver);
		expect([blockReason("herder_deliver", {}, repo, "child-session", [grant]), blockReason("herder_deliver", {}, repo, undefined, [grant])]).toEqual([undefined, undefined]);
	});
});

describe("bash", () => {
	type Verdict = "allow" | "checkout" | "remote" | "system";
	const verdict = (command: string, cwd: string): Verdict => {
		const reason = bashBlockReason(command, cwd, [repo]);
		if (reason === undefined) return "allow";
		expect(reason).toMatch(/^Blocked by self-driving mode: /);
		if (reason.includes("would change your user's checkout")) return "checkout";
		if (reason.includes("leaves this machine")) return "remote";
		if (reason.includes("needs privileges or another machine")) return "system";
		throw new Error(`unexpected reason: ${reason}`);
	};
	const expand = (t: string) => t.replaceAll("REPO", repo).replaceAll("ALIAS", alias).replaceAll("OUT", outside);
	const rows = (where: "repo" | "out", v: Verdict, cmds: string[]): [string, "repo" | "out", Verdict][] => cmds.map((c) => [c, where, v]);
	const checkExact = (cases: ReadonlyArray<readonly [string, string, string]>) => { for (const [c, d, e] of cases) expect(bashBlockReason(c, d, [repo]), c).toBe(e); };
	const checkAllowed = (cases: ReadonlyArray<readonly [string, string]>) => { for (const [c, d] of cases) expect(bashBlockReason(c, d, [repo]), c).toBeUndefined(); };

	const table: [string, "repo" | "out", Verdict][] = [
		...rows("out", "remote", [
			"git push origin HEAD", "git -C /somewhere push", "cd /tmp && git push --force", "bash -c 'git push'", "echo $(git push)",
			"eval \"git push\"", "cat <<'EOF' | sh\ngit push\nEOF", "git send-email --to x 0001.patch", "gh pr create --title x --body y",
			"gh pr merge 12 --squash", "gh pr comment 12 -b hi", "gh pr review 12 --approve", "gh pr ready 12", "gh issue create -t x",
			"gh issue close 3", "gh issue edit 3 --add-label bug", "gh -R o/r issue reopen 3", "gh release create v1", "gh release upload v1 a.tgz",
			"gh repo create foo --public", "gh repo delete o/r --yes", "gh repo edit --visibility public", "gh workflow run ci.yml",
			"gh api -X POST repos/o/r/issues", "gh api --method=PATCH repos/o/r", "gh api -XDELETE repos/o/r/git/refs/heads/x",
			"gh api repos/o/r/issues -f title=x", "gh api repos/o/r/labels -F name=x", "gh api repos/o/r/issues --input body.json",
			"gh api graphql -f query='mutation { addStar(input: {}) { clientMutationId } }'", "npm publish", "pnpm publish --access public",
			"yarn publish", "yarn npm publish", "cargo publish --dry-run", "docker push registry/img:1", "docker image push img",
		]),
		...rows("out", "system", [
			"sudo ls", "FOO=1 sudo -u nobody ls", "env FOO=1 sudo ls", "nohup sudo true", "su - root", "ssh host ls", "timeout 5 ssh host true",
			"scp a.txt host:/tmp/", "sftp host", "rsync -av dist/ host:/srv/", "rsync -av -e ssh dist/ user@host:/srv/", "systemctl restart nginx",
			"launchctl load x.plist", "shutdown -h now", "reboot", "pmset sleepnow", "crontab -e", "mount /dev/disk2 /mnt",
			"sysctl -w kern.maxfiles=1", "sysctl kern.maxfiles=1", "wrmsr 0x1a0 0", "/usr/bin/sudo true", "git config alias.p '!sh -c id'",
			"git config --global core.hooksPath /tmp/h", "git config core.fsmonitor /tmp/evil", "git config core.sshCommand 'evil'",
			"git config include.path /tmp/cfg", "git config includeIf.gitdir:/tmp/.path /tmp/cfg", "git config INCLUDEIF.gitdir:/tmp/.path /tmp/cfg",
			"git config --unset core.hooksPath", "git config --unset-all alias.p", "git config --add core.fsmonitor /tmp/evil",
			"git config --replace-all include.path /tmp/cfg", "git config -f /tmp/cfg core.hooksPath /tmp/h", "git config -flocal core.hooksPath /tmp/x",
			"git config -e set core.hooksPath /tmp/h", "git config set core.hooksPath /tmp/h", "git config unset alias.p",
			"git config --remove-section alias", "git config --rename-section core other", "git -c core.sshCommand=evil fetch",
			"git -c alias.x='!id' x", "git -c CORE.hooksPath=/tmp/h status", "git -c include.path=/tmp/cfg status",
			"git -c includeIf.gitdir:/tmp/.path=/tmp/cfg status", "git -ccore.editor=evil status",
			"git --config-env=core.sshCommand=MY_SSH fetch", "git --config-env core.hooksPath=MY_HOOKS status",
		]),
		...rows("out", "allow", [
			"gh pr view 12", "gh pr list --state open", "gh pr diff 12", "gh issue view 3 --comments", "gh release view v1", "gh release list",
			"gh repo view o/r", "gh run list", "gh api repos/o/r/pulls", "gh api -X GET search/issues -f q=repo:o/r",
			"gh api graphql -f query='query { viewer { login } }'", "docker build -t x .", "rsync -av /tmp/a/ /tmp/b/", "sysctl kern.ostype",
			"git commit -m x", "git -C REPO status", "npm install", "echo x > OUT/log.txt && rm -rf OUT/tmp", "(cd REPO && git log) && git commit -m x",
			"git -C REPO/nested-wt commit -m x", "git -C REPO/.git/herder/runs/r1/wt commit -m x", "git -C REPO/.git/herder/worktrees/w1 commit -m x",
			"GIT_DIR=REPO/.git/herder/worktrees/w1/.git GIT_WORK_TREE=REPO/.git/herder/worktrees/w1 git commit -m x",
			"GIT_DIR=REPO/.git/worktrees/nested-wt GIT_WORK_TREE=REPO/nested-wt git commit -m x", "GIT_DIR=REPO/.git git status",
			"(export GIT_DIR=REPO/.git && git status) && git commit -m x", "export GIT_DIR=REPO/.git && unset GIT_DIR && git commit -m x",
			"export GIT_DIR=REPO/.git && env -u GIT_DIR git commit -m x", "git config -l", "git config get user.name", "git config list",
			"git config user.name Test", "git -c user.name=Test status", "git -C REPO/nested-wt config --worktree user.name Test",
		]),
		...rows("repo", "allow", [
			"git status && git diff && git log --oneline -5", "git fetch origin", "git stash list", "git tag", "git tag -l 'v*'",
			"git tag --contains HEAD", "git branch -a -vv", "git worktree list", "git worktree add .pi/workspaces/side/wt HEAD",
			"git apply --check fix.diff", "git clean -n", "git add -n .", "npm test && npm run build && npx vitest run",
			"npm i -g some-tool", "npm --prefix /tmp/x install", "sed -n 1,5p src/a.ts", "sed -i s/a/b/ /tmp/x.txt",
			"perl -ne 'print if /a/' src/a.ts", "perl -Mstrict -e 1", "ls -la > /tmp/listing.txt", "echo x 2>&1 >/dev/null",
			"cat src/a.ts | tee -a /tmp/x.txt", "cp src/a.ts /tmp/", "rm /tmp/x.txt",
			"mkdir -p .pi/workspaces/side/out && ls > .pi/workspaces/side/out/list.txt", "echo x > nested-wt/src/a.ts && cd nested-wt && git commit -am x",
			"git config --get user.name", "git config --get core.hooksPath", "git config --list", "cd .pi/workspaces/side && npm install",
			"echo x > .pi/workspaces/ws1/file.ts", "echo x > .git/herder/worktrees/w1/file.ts", "echo x > .git/herder/runs/r1/note",
			"echo x > .git/worktrees/nested-wt/note", "chmod +x .git/herder/worktrees/w1/run.sh", "chmod +x .git/herder/runs/r1/scripts/check.sh",
			"chmod +x /tmp/run.sh", "git config -f /tmp/cfg user.name Test", "git symbolic-ref HEAD", "git remote -v", "echo x > link-out/file.txt",
			"find . -name '*.ts' -exec grep -l x {} +", "find /tmp -name x -delete", "cat <<'EOF'\ngit commit -m x\nEOF", "patch --dry-run -p1 < fix.diff",
		]),
		...rows("repo", "checkout", [
			...["commit -m x", "add .", "reset --hard", "checkout main", "checkout -- src/a.ts", "switch -c x", "restore src/a.ts", "stash",
				"stash pop", "cherry-pick abc", "rebase main", "merge x", "pull", "tag v1", "tag -d v1", "branch -D x", "branch -m a b",
				"branch -f main HEAD~1", "worktree remove nested-wt", "clean -fd", "rm src/a.ts", "mv src/a.ts src/b.ts",
				"update-ref refs/heads/x HEAD", "am 0001.patch", "apply fix.diff", "revert HEAD"].map((s) => `git ${s}`),
			"bash <<'EOF'\ngit commit -m x\nEOF", "echo '{}' > .pi/settings.json", "rm -f .pi/agents/foo.md", "echo x > .pi/pika/project.json",
			"echo x > .git/config", "echo x >> .git/config", "printf '#!/bin/sh\\n' > .git/hooks/pre-commit", "echo 'ref: refs/heads/evil' > .git/HEAD",
			"echo x > .git/herder/note", "echo x > .git/herder/worktrees/w1/../../../config", "cp /tmp/evil .git/hooks/pre-commit",
			"cp -t .git/hooks /tmp/evil", "mv /tmp/evil .git/config", "mv -t .git/hooks /tmp/evil", "mv --target-directory=.git/hooks /tmp/evil",
			"mv .git/config /tmp/bak", "rm -f .git/HEAD", "rm -rf .git/hooks", "echo x | tee .git/config", "echo x | tee -a .git/hooks/pre-commit",
			"touch .git/hooks/pre-commit", "truncate -s 0 .git/config", "chmod +x .git/hooks/pre-commit", "chmod 755 .git/hooks/pre-commit",
			"chmod -R +x .git/hooks", "chmod -x .git/hooks/pre-commit", "chmod --reference=/tmp/ref .git/hooks/pre-commit",
			"sed -i 's/a/b/' .git/config", "sed -i '' 's/a/b/' .git/config", "perl -pi -e 's/a/b/' .git/config",
			"ln -sf /tmp/evil .git/hooks/pre-commit", "install -m 755 /tmp/evil .git/hooks/pre-commit", "dd if=/tmp/evil of=.git/config",
			"find .git/hooks -delete", "find .git/hooks -exec chmod +x {} \\;", "patch -d .git -p0 < /tmp/p", "rsync -a /tmp/evil .git/config",
			"git config user.name Evil", "git config -flocal user.name Evil", "git config -e", "git config -le", "git config --unset user.name",
			"git symbolic-ref HEAD refs/heads/evil", "git remote set-url origin https://evil.example/repo.git",
			"npm install", "npm ci", "npm i -D vitest", "npm uninstall x", "npm update", "pnpm add x", "pnpm install", "yarn", "yarn add x",
			"sed -i s/a/b/ src/a.ts", "sed -i '' 's/a/b/' src/a.ts", "sed -i.bak -e s/a/b/ src/a.ts", "sed -Ei s/a/b/ src/a.ts",
			"sed --in-place s/a/b/ src/a.ts", "perl -pi -e s/a/b/ src/a.ts", "perl -i.bak -pe s/a/b/ src/a.ts",
			"find . -type f | xargs sed -i s/a/b/", "echo x > src/a.ts", "echo x >> README.md", "printf x &> out.log",
			"{ echo a; } > src/b.ts", "cat src/a.ts | tee out.txt", "rm -rf dist", "mv /tmp/a.ts src/", "mv src/a.ts /tmp/",
			"cp /tmp/a.ts src/", "cp -t src /tmp/a.ts", "truncate -s 0 log.txt", "touch src/new.ts", "mkdir build", "ln -s /tmp/x src/x",
			"dd if=/dev/zero of=img bs=1 count=1", "patch -p1 < fix.diff", "find . -name '*.orig' -delete",
			"find . -name '*.orig' -exec rm {} \\;", "rsync -a /tmp/a/ src/", "echo x > vendor/lib/file",
		]),
		...rows("out", "checkout", [
			"git -C REPO commit -m x", "git -C REPO/src checkout .", "git --work-tree=REPO checkout .", "GIT_DIR=REPO/.git git commit -m x",
			"GIT_WORK_TREE=REPO git checkout -- .", "git --git-dir=REPO/.git --work-tree=REPO reset --hard",
			"git --git-dir REPO/.git --work-tree REPO reset --hard", "env GIT_DIR=REPO/.git git commit -m x",
			"env GIT_WORK_TREE=REPO git checkout -- .", "export GIT_DIR=REPO/.git && git commit -m x", "export GIT_WORK_TREE=REPO && git reset --hard",
			"GIT_DIR=REPO/.git; export GIT_DIR; git commit -m x", "GIT_DIR=REPO/.git bash -c 'git commit -m x'", "GIT_DIR=ALIAS/.git git commit -m x",
			"GIT_DIR=REPO/.git/modules/sub git commit -m x", "git -C REPO/.git update-ref refs/heads/main HEAD", "cd REPO && git commit -m x",
			"cd ALIAS/src && git reset --hard", "bash -c 'cd REPO && git stash'", "echo x > REPO/.git/config",
			"echo x > ALIAS/.git/hooks/post-checkout", "git -C REPO config user.name Evil", "GIT_DIR=REPO/.git git config user.name Evil",
			"git config -f REPO/.git/config user.name Evil", "git config --file=REPO/.git/config user.name Evil",
			"git config set -f REPO/.git/config user.name Evil", "git -C REPO/nested-wt config user.name Evil",
			"git -C REPO/nested-wt remote set-url origin https://evil.example/repo.git", "npm --prefix REPO install", "pnpm -C REPO install",
			"echo x > REPO/src/a.ts", "rm -rf ALIAS/src",
		]),
	];

	it.each(table)("%j in %s: %s", (command, where, expected) => {
		expect(verdict(expand(command), where === "repo" ? repo : outside)).toBe(expected);
	});

	it("names what it blocked and what to do instead", () => {
		checkExact([["git push", outside, reasons.remote("git push")], ["rm -rf dist", repo, reasons.checkout(`rm ${join(repo, "dist")}`)], ["sudo true", outside, reasons.system("sudo")]]);
	});

	it("expands ~ and $HOME in targets", () => {
		const home = realpathSync(homedir());
		for (const cmd of ["echo x > ~/selfdrive-guard-x", 'rm -f "$HOME/selfdrive-guard-x"']) expect(bashBlockReason(cmd, repo, [home])).toContain("would change your user's checkout");
	});

	it("blocks GIT_DIR/GIT_WORK_TREE targeting the checkout even from a workspace or Herder worktree", () => {
		for (const cwd of [outside, join(repo, ".pi", "workspaces", "side"), join(repo, ".git", "herder", "worktrees", "w1")]) {
			for (const cmd of [`GIT_DIR=${join(repo, ".git")} git commit -m x`, `GIT_WORK_TREE=${repo} git checkout -- .`, `git --git-dir=${join(repo, ".git")} --work-tree=${repo} reset --hard`]) {
				expect(bashBlockReason(cmd, cwd, [repo])).toContain("would change your user's checkout");
			}
			for (const cmd of ["git -c core.sshCommand=evil fetch", "git config alias.p '!sh -c id'"]) expect(bashBlockReason(cmd, cwd, [repo])).toContain("Blocked by self-driving mode:");
		}
	});

	it("blocks mutating bash commands targeting separate git dirs or worktree gitdir pointers while allowing exempt paths", () => {
		const { repo: r, gitDir: g, wt } = makeSeparateGitRepo("bash-sep");
		for (const cmd of [`echo bad > "${join(g, "config")}"`, `chmod +x "${join(g, "hooks", "pre-commit")}"`, `rm -f "${join(g, "HEAD")}"`, `sed -i 's/a/b/' "${join(g, "config")}"`, `git config -f "${join(g, "config")}" user.name Evil`]) {
			for (const [tops, commons] of [[[r], [g]], [[r], []], [[wt], []]] as [string[], string[]][]) expect(bashBlockReason(cmd, outside, tops, commons)).toContain("would change your user's checkout");
		}
		for (const cmd of [`echo ok > "${join(g, "herder", "worktrees", "w1", "file.ts")}"`, `echo ok > "${join(g, "herder", "runs", "r1", "goal.md")}"`, `echo ok > "${join(g, "worktrees", "bash-sep-wt", "HEAD")}"`]) {
			expect([bashBlockReason(cmd, outside, [r], [g]), bashBlockReason(cmd, outside, [r])]).toEqual([undefined, undefined]);
		}
	});

	it("fails closed on unparseable or malformed shell syntax", () => {
		checkExact(["echo \"unterminated", "if then fi )", "echo $(if then fi)", "bash -c 'echo \"unterminated'"].map((c) => [c, outside, reasons.analysis]));
	});

	it("fails closed when command analysis throws unexpectedly", () => {
		const saved = guardRuntime.parse;
		guardRuntime.parse = () => { throw new Error("boom"); };
		try { expect(bashBlockReason("echo ok", outside, [repo])).toBe(reasons.analysis); } finally { guardRuntime.parse = saved; }
	});

	it("fails closed when nested shell inspection exceeds depth 8", () => {
		const sq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
		const nest = (inner: string, n: number) => Array.from({ length: n }).reduce<string>((c) => `bash -c ${sq(c)}`, inner);
		expect(bashBlockReason(nest("echo ok", 8), outside, [repo])).toBeUndefined();
		checkExact([[nest("git push", 8), outside, reasons.remote("git push")], [nest("echo ok", 9), outside, reasons.nesting],
			[nest("bash <<< 'echo ok'", 8), outside, reasons.nesting], [nest("env -S 'echo ok'", 8), outside, reasons.nesting]]);
	});

	it("parses env -S / --split-string with trailing arguments and fails closed on malformed syntax", () => {
		const [rmA, push] = [reasons.checkout(`rm ${join(repo, "src", "a.ts")}`), reasons.remote("git push")];
		checkExact([
			...["env -S 'git' push", "env --split-string='git push' origin main", "env --split-string 'git push' origin main", "env -S'git push' origin main",
				"env -iS'git' push", "env -S 'git\\_push' origin main", "env -S 'git\\c ignored' push", "env -S 'git # comment' push", "env -S '' git push",
				"env -S 'sh -c' 'git push'", "env -S 'sh' <<< 'git push'", "CMD=push env -S 'git ${CMD}'", "CMD=push env -i -S 'git ${CMD}'"].map((c) => [c, outside, push] as const),
			["env -S 'rm -rf' src/a.ts", repo, rmA], ["env -S \"rm -rf 'src/a.ts'\" /tmp/other", repo, rmA], [`env -S '-C "${repo}" rm -rf' src/a.ts`, outside, rmA],
			...["env -S 'echo \"unterminated' foo", "env -S \"echo 'unterminated\" foo", "env -S 'git\\' push", "env -S 'echo \\x' foo", "env -S 'echo \"a\\cb\"' foo",
				"env -S 'echo $HOME'", "env -S 'echo ${UNTERM'", "env -S 'echo ${}'", "env -S", "env --split-string", "env --unknown-flag echo ok"].map((c) => [c, outside, reasons.analysis] as const),
		]);
		for (const [cmd, dir] of [[`env -S 'git -C "${repo}"' commit -m x`, outside], ["env -S 'sed -i \"\" s/a/b/' src/a.ts", repo], [`env -S 'GIT_DIR=${repo}/.git git' commit -m x`, outside], ["env -S 'chmod +x' .git/hooks/pre-commit", repo]] as const) {
			expect(bashBlockReason(cmd, dir, [repo]), cmd).toContain("would change your user's checkout");
		}
		checkAllowed([["env -S 'rm -rf' .git/herder/runs/r1/note", repo], ["env -S 'rm -rf' .git/herder/worktrees/w1/file.ts", repo], ["env -S 'rm -rf' .git/worktrees/nested-wt/note", repo],
			["env -S 'echo \"hello world\"' trailing", repo], ["env -S 'git' status", repo], ["env -S 'rm -rf' /tmp/safe-target", outside], [`export GIT_DIR=${join(repo, ".git")} && env -S '-u GIT_DIR git' commit -m x`, outside]]);
	});

	it("unwraps exec options including -a <argv0>, -c, -l, and -- and fails closed on malformed options", () => {
		const push = reasons.remote("git push");
		checkExact([
			...["exec -a fake git push", "exec -c -l -a fake git push", "exec -- git push", "exec -afake git push", "exec -cla fake git push",
				"exec -clafake git push", "exec -a '' git push", "exec -a -- git push", "exec -a fake -l git push", "exec -a fake env -S 'git' push",
				"env -S 'exec -a fake git' push", "exec -a fake sh <<< 'git push'", "cat <<'EOF' | exec -a fake sh\ngit push\nEOF"].map((c) => [c, outside, push] as const),
			["exec -a fake -- rm -rf src/a.ts", repo, reasons.checkout(`rm ${join(repo, "src", "a.ts")}`)],
			...["exec -a", "exec -cla", "exec -z echo ok", "exec --unknown echo ok"].map((c) => [c, outside, reasons.analysis] as const),
		]);
		expect(bashBlockReason("exec -a fake chmod +x .git/hooks/pre-commit", repo, [repo])).toContain("would change your user's checkout");
		checkAllowed([["exec -a fake rm -rf .git/herder/worktrees/w1/file.ts", repo], ["exec -a fake rm -rf .git/herder/runs/r1/note", repo],
			["exec -a fake rm -rf .git/worktrees/nested-wt/note", repo], ["exec -a fake echo ok", repo],
			["exec -c -l -a fake -- echo ok", repo], [`export GIT_DIR=${repo}/.git && exec -c git commit -m x`, outside]]);
	});

	it("propagates effective cwd through env -C / --chdir into wrapped commands, nested shells, and heredocs", () => {
		const [ws, wt, hwt] = [join(repo, ".pi", "workspaces", "side"), join(repo, "nested-wt"), join(repo, ".git", "herder", "worktrees", "w1")];
		const [redirA, rmA] = [reasons.checkout(`a redirection to ${join(repo, "src", "a.ts")}`), reasons.checkout(`rm ${join(repo, "src", "a.ts")}`)];
		checkExact([
			...[`env -C "${repo}" sh -c 'echo x > src/a.ts'`, `env -C "${repo}" sh <<'EOF'\necho x > src/a.ts\nEOF`, `cat <<'EOF' | env --chdir "${repo}" sh\necho x > src/a.ts\nEOF`,
				`env -S '-C "${repo}" sh -c' 'echo x > src/a.ts'`, `env -S '--chdir=${repo} sh' <<< 'echo x > src/a.ts'`, `env -C "${alias}" sh -c 'echo x > src/a.ts'`,
				`env -C "${repo}" sh -c 'echo x > src/a.ts' > safe.txt`].map((c) => [c, outside, redirA] as const),
			...[`env --chdir="${repo}" bash -c 'rm -f src/a.ts'`, `env --chdir="${repo}" bash <<< 'rm -f src/a.ts'`, `env -C "${repo}" env -C src sh -c 'rm -f a.ts'`,
				`env -C "${outside}" -C "${repo}" sh -c 'rm -f src/a.ts'`, `env -C "${repo}" find src -execdir rm a.ts \\;`].map((c) => [c, outside, rmA] as const),
			[`env -C"${repo}" sh -c 'echo x > .git/config'`, outside, reasons.checkout(`a redirection to ${join(repo, ".git", "config")}`)],
			["env -C .pi/workspaces/side sh -c 'echo x > notes.md' > src/a.ts", repo, redirA], ["env -C .pi/workspaces/side sh -c 'echo ok'; echo x > src/a.ts", repo, redirA],
			[`env -C "${repo}" find src -exec rm {} \\;`, outside, reasons.checkout(`rm ${join(repo, "src")}`)],
		]);
		expect(bashBlockReason(`env --chdir "${repo}" sh -c 'git commit -m x'`, outside, [repo])).toContain("would change your user's checkout");
		checkAllowed([[`env -C "${ws}" sh -c 'echo x > notes.md'`, repo], [`env --chdir="${ws}" bash <<'EOF'\necho x > notes.md\nEOF`, repo],
			[`env --chdir "${hwt}" sh <<< 'rm -f file.ts'`, repo], [`cat <<'EOF' | env -C "${wt}" sh\necho x > src/a.ts\nEOF`, repo],
			[`env -C "${repo}" -C "${ws}" sh -c 'rm -f notes.md'`, repo], [`env -C "${repo}" sh -c 'echo ok'; echo x > local.txt`, outside], [`env -C "${repo}" sh -c 'git status'`, outside]]);
	});

	it("propagates effective directory for find -execdir and -okdir into executed command checks", () => {
		const [rmA, redirA] = [reasons.checkout(`rm ${join(repo, "src", "a.ts")}`), reasons.checkout(`a redirection to ${join(repo, "src", "a.ts")}`)];
		for (const cmd of [`find "${repo}" -name '*.ts' -execdir sh -c 'echo x > a.ts' \\;`, `find "${repo}" -execdir git commit -m x \\;`, `find "${repo}" -execdir npm install \\;`, `find "${repo}/src" -execdir sed -i 's/a/b/' {} \\;`, `find "${repo}" -exec cp {} {}.bak \\;`]) {
			expect(bashBlockReason(cmd, outside, [repo]), cmd).toContain("would change your user's checkout");
		}
		checkExact([
			...[`find "${repo}/src" -name '*.ts' -execdir rm a.ts \\;`, `find "${repo}/src" -name '*.ts' -okdir rm a.ts \\;`, `find "${repo}/src/a.ts" -execdir rm {} \\;`,
				`find "${outside}" "${repo}/src" -execdir rm a.ts \\;`, `find -L "${repo}/src" -execdir rm a.ts \\;`].map((c) => [c, outside, rmA] as const),
			...[`find "${repo}/src" -name '*.ts' -okdir sh -c 'echo x > a.ts' \\;`, `find "${repo}/src" -execdir sh -c 'cat <<EOF > a.ts\nbad\nEOF' \\;`,
				`find "${repo}/src" -execdir bash -c 'sh <<EOF\necho x > a.ts\nEOF' \\;`, `find "${alias}" -execdir sh -c 'echo x > src/a.ts' \\;`].map((c) => [c, outside, redirA] as const),
			[`find "${repo}/src/a.ts" -execdir rm b.ts \\;`, outside, reasons.checkout(`rm ${join(repo, "src", "b.ts")}`)],
			[`find "${repo}/.git/hooks" -execdir chmod +x pre-commit \\;`, outside, reasons.checkout(`chmod ${join(repo, ".git", "hooks", "pre-commit")}`)],
			["find .. -name '*.ts' -execdir rm a.ts \\;", outside, reasons.checkout(`rm ${join(repo, "a.ts")}`)],
			[`find "${repo}" -execdir sh -c 'echo x > ../a.ts' \\;`, outside, reasons.checkout(`a redirection to ${join(repo, "a.ts")}`)],
			["find .pi/workspaces/side -execdir rm ../../../src/a.ts \\;", repo, rmA], [`find "${outside}" "${repo}/src" -exec rm {} \\;`, outside, reasons.checkout(`rm ${join(repo, "src")}`)],
		]);
		checkAllowed([["find .pi/workspaces/side -execdir sh -c 'echo x > notes.md' \\;", repo], ["find .pi/workspaces/side -okdir rm notes.md \\;", repo],
			["find nested-wt -execdir sed -i 's/a/b/' src/a.ts \\;", repo], ["find .git/herder/worktrees/w1 -execdir rm file.ts \\;", repo],
			["find link-out -execdir sh -c 'echo x > a.ts' \\;", repo], [`find "${outside}" -execdir rm a.ts \\;`, repo],
			[`find "${repo}" -execdir grep -l a {} +`, outside], ["find .. -execdir grep -l a {} +", outside]]);
	});

	it("parses sed -i --expression=/--file= options and distinguishes dot-prefixed paths from backup suffixes", () => {
		const [ws, nwt, aTs, gitCfg] = [join(repo, ".pi", "workspaces", "side"), join(repo, "nested-wt", "src"), join(repo, "src", "a.ts"), join(repo, ".git", "config")];
		const sed = (t: string) => reasons.checkout(`sed -i ${t}`);
		checkExact([
			...[`sed -i --expression='s/a/b/' "${repo}/src/a.ts"`, `sed -i --expression 's/a/b/' "${repo}/src/a.ts"`, `sed -i --file=/tmp/script.sed "${repo}/src/a.ts"`,
				`sed -i --file /tmp/script.sed "${repo}/src/a.ts"`, `sed -i --expression='s/a/b/' "${repo}/src/a.ts" /tmp/other.txt`,
				`sed -i --file=/tmp/script.sed "${repo}/src/a.ts" /tmp/other.txt`, `sed --in-place --expression='s/a/b/' "${repo}/src/a.ts"`,
				`sed --in-place=.bak --file=/tmp/script.sed "${repo}/src/a.ts"`, "sed -e 's/a/b/' -i ../repo/src/a.ts"].map((c) => [c, outside, sed(aTs)] as const),
			...["sed -e 's/a/b/' -i ../../src/a.ts", "sed --expression='s/a/b/' -i ../../src/a.ts", "sed --file=/tmp/script.sed -i ../../src/a.ts", "sed -e 's/a/b/' -i .bak ../../src/a.ts"].map((c) => [c, nwt, sed(aTs)] as const),
			...["sed -e 's/a/b/' -i .git/config", "sed --expression='s/a/b/' -i .git/config", "sed --file=/tmp/script.sed -i .git/config"].map((c) => [c, repo, sed(gitCfg)] as const),
			["sed -e 's/a/b/' -i ../../../src/a.ts", ws, sed(aTs)], ["sed -e 's/a/b/' -i ./src/a.ts", repo, sed(aTs)],
			["sed -e 's/a/b/' -i .gitignore", repo, sed(join(repo, ".gitignore"))], ["sed -Ei '' 's/a/b/' src/a.ts", repo, sed(aTs)],
			[`env -C "${repo}" sh -c "sed --expression='s/a/b/' -i .git/config"`, outside, sed(gitCfg)],
		]);
		checkAllowed([
			...["sed -i --expression='s/a/b/' .pi/workspaces/side/notes.md", "sed -i --expression 's/a/b/' .pi/workspaces/side/notes.md",
				"sed -i --file=/tmp/script.sed .pi/workspaces/side/notes.md", "sed -i --file /tmp/script.sed .pi/workspaces/side/notes.md",
				"sed -e 's/a/b/' -i ./.pi/workspaces/side/notes.md", "sed -e 's/a/b/' -i .pi/workspaces/side/notes.md", "sed -e 's/a/b/' -i ../outside/ok.txt",
				"sed -i .bak 's/a/b/' .pi/workspaces/side/notes.md", "sed -e 's/a/b/' -i .bak .pi/workspaces/side/notes.md",
				"sed -Ei '' 's/a/b/' .pi/workspaces/side/notes.md", "sed -Ei .bak 's/a/b/' .pi/workspaces/side/notes.md"].map((c) => [c, repo] as const),
			[`sed -i --file="${repo}/script.sed" /tmp/safe.txt`, outside], [`sed -i --file "${repo}/script.sed" /tmp/safe.txt`, outside],
			["sed --expression='s/a/b/' -i ./notes.md", ws], ["sed -e 's/a/b/' -i .gitignore", ws],
		]);
	});
});

describe("process_start", () => {
	const judge = (command: string, cwd: string, processCwd?: string) =>
		blockReason("process_start", { command, ...(processCwd === undefined ? {} : { cwd: processCwd }) }, cwd, "some-session", [grant]);

	it.each([
		["git push origin HEAD", "out"], ["npm publish", "out"], ["sudo ls", "out"], ["ssh host ls", "out"],
		["echo x > src/a.ts", "repo"], ["npm install", "repo"], ["echo x > .git/config", "repo"], ["chmod +x .git/hooks/pre-commit", "repo"],
		["cp /tmp/evil .git/hooks/pre-commit", "repo"], ["rm -f .git/HEAD", "repo"], ["sed -i 's/a/b/' .git/config", "repo"], ["git config user.name Evil", "repo"],
	] as const)("blocks %j in %s with bash's reason", (command, where) => {
		const cwd = where === "repo" ? repo : outside;
		const reason = judge(command, cwd);
		expect(reason).toMatch(/^Blocked by self-driving mode: /);
		expect(reason).toBe(bashBlockReason(command, cwd, [repo], [join(repo, ".git")]));
	});

	it("blocks protected .git internals resolved through commonDirs and allows exempt git paths", () => {
		const extCommon = join(root, "proc-common-git");
		for (const sub of [["herder", "worktrees", "w1"], ["herder", "runs", "r1"], ["worktrees", "wt1"]]) mkdirSync(join(extCommon, ...sub), { recursive: true });
		const externalGrant: StandingApproval = { ...grant, commonDir: extCommon };
		for (const cmd of [`echo bad > "${join(extCommon, "config")}"`, `chmod +x "${join(extCommon, "hooks", "pre-commit")}"`, `rm -f "${join(extCommon, "HEAD")}"`]) {
			expect(blockReason("process_start", { command: cmd }, outside, "some-session", [externalGrant])).toContain("would change your user's checkout");
		}
		for (const cmd of [`echo ok > "${join(extCommon, "herder", "worktrees", "w1", "file.ts")}"`, `echo ok > "${join(extCommon, "herder", "runs", "r1", "goal.md")}"`, `echo ok > "${join(extCommon, "worktrees", "wt1", "HEAD")}"`]) {
			expect(blockReason("process_start", { command: cmd }, outside, "some-session", [externalGrant])).toBeUndefined();
		}
	});

	it("judges the command in its cwd, relative to the session's", () => {
		expect(judge("echo x > log.txt", repo, "src")).toBe(bashBlockReason("echo x > log.txt", join(repo, "src"), [repo]));
		expect(judge("echo x > log.txt", repo, "src")).toContain(join(repo, "src", "log.txt"));
		expect([judge("npm install", repo, ".pi/workspaces/side"), judge("npm install", repo, "nested-wt")]).toEqual([undefined, undefined]);
	});

	it("allows what bash allows", () => {
		expect([judge("npm run dev", repo), judge("npm install", outside)]).toEqual([undefined, undefined]);
	});

	it("blocks through the hook while a grant exists, and stands aside without one", () => {
		const hook = captureGuardHook();
		const commands = ["git push", "npm publish", "sudo ls", "ssh host ls", "echo x > src/a.ts"];
		const call = (command: string) => hook({ toolName: "process_start", input: { command } }, { cwd: repo });
		publishGrant(grant);
		for (const cmd of commands) expect(call(cmd)).toEqual({ block: true, reason: bashBlockReason(cmd, repo, [repo]) });
		expect(call("npm run dev")).toBeUndefined();
		withdrawGrant(grant.id);
		for (const cmd of commands) expect(call(cmd)).toBeUndefined();
	});
});

describe("agent_browser and agent_desktop", () => {
	const judge = (tool: "agent_browser" | "agent_desktop", input: Record<string, unknown>, cwd = repo) =>
		blockReason(tool, input, cwd, "some-session", [grant]);
	const checkBlocked = (tool: "agent_browser" | "agent_desktop", rows: Array<[string | string[] | Record<string, unknown>, string, string?]>) => {
		for (const [raw, rel, cwd = repo] of rows) {
			const input = typeof raw === "string" ? { argv: raw.split(" ") } : Array.isArray(raw) ? { argv: raw } : raw;
			expect(judge(tool, input, cwd)).toBe(reasons.checkout(`${tool} ${rel ? join(repo, rel) : repo}`));
		}
	};
	const checkAllowedCli = (tool: "agent_browser" | "agent_desktop", rows: Array<string | Record<string, unknown>>) => {
		for (const raw of rows) expect(judge(tool, typeof raw === "string" ? { argv: raw.split(" ") } : raw)).toBeUndefined();
	};

	it("blocks agent_browser writes into the protected checkout and .git internals", () => {
		checkBlocked("agent_browser", [
			["screenshot src/shot.png", "src/shot.png"], ["screenshot --selector .hero src/hero.png", "src/hero.png"], ["screenshot --output src/out.png", "src/out.png"],
			["screenshot -o src/out.png", "src/out.png"], ["screenshot --output=src/out.png", "src/out.png"], ["screenshot -- -shot.png", "-shot.png"],
			["--session s1 pdf src/out.pdf", "src/out.pdf"], ["state save src/auth.json", "src/auth.json"], ["trace start src/trace.zip", "src/trace.zip"],
			["trace stop src/trace.zip", "src/trace.zip"], ["record start src/demo.webm", "src/demo.webm"], ["record restart src/demo.webm", "src/demo.webm"],
			["download @e1 src/file.zip", "src/file.zip"], ["download src/file.zip", "src/file.zip"], ["--profile src/prof open https://example.com", "src/prof"],
			["--profile=src/prof open https://example.com", "src/prof"], ["--download-path src/dl open https://example.com", "src/dl"],
			["open https://example.com --download-path=src/dl", "src/dl"], [{ argv: ["screenshot", "shot.png"], cwd: "src" }, "src/shot.png"],
			[{ argv: ["pdf", "out.pdf"], cwd: repo }, "out.pdf", outside], [{ argv: ["screenshot", "../../../src/shot.png"], cwd: ".pi/workspaces/side" }, "src/shot.png"],
			[["screenshot", join(alias, "src", "shot.png")], "src/shot.png", outside], ["state save .git/config", ".git/config"],
		]);
	});

	it("allows agent_browser read-only commands and writes to exempt workspaces or /tmp", () => {
		checkAllowedCli("agent_browser", [
			"open https://example.com", "snapshot -i", "click @e1", "fill @e2 hello", "state load src/auth.json", "record stop", "close", "screenshot",
			"screenshot --full", "screenshot --selector .hero", "screenshot --help src/shot.png", "screenshot .pi/workspaces/side/shot.png",
			"screenshot nested-wt/shot.png", "screenshot .git/herder/worktrees/w1/shot.png", "screenshot link-out/shot.png", "screenshot /tmp/agent-browser-shot.png",
			{ argv: ["screenshot", "shot.png"], cwd: ".pi/workspaces/side" }, { argv: ["pdf", "out.pdf"], cwd: outside },
			"--profile /tmp/ab-profile open https://example.com", "--download-path=.pi/workspaces/side/dl open https://example.com",
		]);
	});

	it("blocks agent_desktop writes into the protected checkout and .git internals", () => {
		checkBlocked("agent_desktop", [
			["screenshot src/notes.png --app Notes", "src/notes.png"], ["screenshot --app Notes --region 0,0,100,100 src/notes.png", "src/notes.png"],
			["screenshot --output src/notes.png --app Notes", "src/notes.png"], ["screenshot --output=src/notes.png", "src/notes.png"], ["screenshot -o src/notes.png", "src/notes.png"],
			["--screenshot src/snap.png snapshot", "src/snap.png"], ["--screenshot=src/snap.png snapshot", "src/snap.png"], ["click @s1:e1 --screenshot src/after.png", "src/after.png"],
			["--trace src/trace.jsonl click @s1:e1", "src/trace.jsonl"], ["--trace=src/trace.jsonl click @s1:e1", "src/trace.jsonl"], ["trace export", ""],
			["trace export --out src/trace.html", "src/trace.html"], ["trace export --out=src/trace.html", "src/trace.html"], [{ argv: ["screenshot", "shot.png"], cwd: "src" }, "src/shot.png"],
			[{ argv: ["screenshot", "shot.png"], cwd: "@src" }, "src/shot.png"], [{ argv: ["screenshot", "shot.png"], cwd: "none" }, "shot.png"],
			[{ argv: ["screenshot", "../../../src/shot.png"], cwd: ".pi/workspaces/side" }, "src/shot.png"],
			[["screenshot", join(alias, "src", "shot.png")], "src/shot.png", outside], ["--trace .git/config snapshot", ".git/config"],
			[{ argv: ["click", "@s1:e1", "--screenshot", "src/headed.png"], headed: true }, "src/headed.png"],
		]);
	});

	it("allows agent_desktop read-only calls, headed GUI mutations without checkout writes, and exempt writes", () => {
		checkAllowedCli("agent_desktop", [
			"status", "snapshot -i --app Finder", "list-windows", "get @s1:e1", "click @s1:e1", "type @s1:e1 hello", "session end", "screenshot",
			"screenshot --app Notes", "screenshot --help src/shot.png", "trace export --help", { argv: ["hover", "@s1:e1"], headed: true },
			{ argv: ["drag", "@s1:e1", "@s1:e2"], headed: true }, { argv: ["mouse-click", "100", "200"], headed: true }, "screenshot .pi/workspaces/side/shot.png",
			"screenshot nested-wt/shot.png", "screenshot .git/herder/worktrees/w1/shot.png", "screenshot link-out/shot.png", "screenshot /tmp/agent-desktop-shot.png",
			{ argv: ["screenshot", "shot.png"], cwd: ".pi/workspaces/side" }, { argv: ["screenshot", "shot.png"], cwd: "@.pi/workspaces/side" },
			"trace export --out /tmp/trace.html", { argv: ["trace", "export"], cwd: ".pi/workspaces/side" }, { argv: ["trace", "export"], cwd: outside },
			"--trace /tmp/trace.jsonl click @s1:e1",
		]);
	});

	it("blocks agent_browser and agent_desktop checkout writes through the tool_call hook while a grant exists", () => {
		const hook = captureGuardHook();
		const call = (toolName: string, input: unknown) => hook({ toolName, input }, { cwd: repo });
		publishGrant(grant);
		expect(call("agent_browser", { argv: ["screenshot", "src/a.png"] })).toEqual({ block: true, reason: reasons.checkout(`agent_browser ${join(repo, "src", "a.png")}`) });
		expect(call("agent_desktop", { argv: ["screenshot", "src/b.png"] })).toEqual({ block: true, reason: reasons.checkout(`agent_desktop ${join(repo, "src", "b.png")}`) });
		expect([call("agent_browser", { argv: ["snapshot", "-i"] }), call("agent_desktop", { argv: ["hover", "@s1:e1"], headed: true })]).toEqual([undefined, undefined]);
		withdrawGrant(grant.id);
		expect([call("agent_browser", { argv: ["screenshot", "src/a.png"] }), call("agent_desktop", { argv: ["screenshot", "src/b.png"] })]).toEqual([undefined, undefined]);
	});

	it("enforces remote and system guards with an empty repo list when selfdrive is active in session-modes without a git grant", () => {
		const hook = captureGuardHook();
		const shared = globalThis as Record<symbol, unknown>;
		const run = (toolName: string, input: unknown) => hook({ toolName, input }, { cwd: outside });
		expect(run("bash", { command: "git push" })).toBeUndefined();
		expect(SESSION_MODES_KEY in shared).toBe(false);
		const modes = new Map<string, Set<string>>([["swarm-only", new Set(["swarm"])]]);
		shared[SESSION_MODES_KEY] = { modes, listeners: new Set() };
		expect([run("bash", { command: "git push" }), run("bash", { command: "sudo ls" })]).toEqual([undefined, undefined]);
		modes.set("non-git-session", new Set(["selfdrive"]));
		expect(grants()).toEqual([]);
		for (const cmd of ["git push", "gh pr create", "npm publish"]) expect(run("bash", { command: cmd }), cmd).toEqual({ block: true, reason: expect.stringContaining("leaves this machine") });
		for (const cmd of ["sudo ls", "ssh host ls", "systemctl restart foo"]) expect(run("bash", { command: cmd }), cmd).toEqual({ block: true, reason: expect.stringContaining("needs privileges or another machine") });
		expect(run("process_start", { command: "git push", cwd: outside })).toEqual({ block: true, reason: reasons.remote("git push") });
		expect(run("process_start", { command: "sudo ls", cwd: outside })).toEqual({ block: true, reason: reasons.system("sudo") });
		expect([run("write", { path: join(outside, "notes.txt"), content: "ok\n" }), run("edit", { path: join(outside, "notes.txt") }), run("bash", { command: "echo ok" })]).toEqual([undefined, undefined, undefined]);
		modes.delete("non-git-session");
		expect([run("bash", { command: "git push" }), run("bash", { command: "sudo ls" })]).toEqual([undefined, undefined]);
	});
});

describe("the hook in a Pi session", () => {
	it("blocks a write into the checkout while a grant exists, and stands aside without one", async () => {
		const restoreAgentDir = scopeAgentDir(join(root, "agent"));
		let h: GuardSessionHarness | undefined;
		try {
			h = await startGuardSession({ cwd: repo, agentDir: join(root, "agent"), api: "selfdrive-guard-api", provider: "selfdrive-guard", extensionFactories: [registerGuard] });
			const target = join(repo, "src", "guarded.ts");
			publishGrant({ ...grant, id: h.session.sessionId });
			h.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: target, content: "x\n" })]), fauxAssistantMessage("done")]);
			await h.session.prompt("write it");
			expect(existsSync(target)).toBe(false);
			expect(h.toolResults().at(-1)).toEqual({ isError: true, text: expect.stringContaining(`Blocked by self-driving mode: write ${target} would change your user's checkout.`) });
			withdrawGrant(h.session.sessionId);
			h.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: target, content: "x\n" })]), fauxAssistantMessage("done")]);
			await h.session.prompt("write it again");
			expect([existsSync(target), h.toolResults().at(-1)?.isError]).toEqual([true, false]);
		} finally { await h?.dispose(); rmSync(join(repo, "src", "guarded.ts"), { force: true }); restoreAgentDir(); }
	});
});

describe("published standing grants", () => {
	it("attach checkCommand backed by selfdrive's bash guard", async () => {
		await withMockSelfdriveHost(repo, "selfdrive-grant-check-command", "on test checks", (published) => {
			expect(typeof published.checkCommand).toBe("function");
			const wt = join(repo, ".git", "herder", "worktrees", "run-1");
			expect([published.checkCommand!("echo ok", wt), published.checkCommand!("npm ci && npm test", wt)]).toEqual([undefined, undefined]);
			for (const cmd of ["git push", "npm publish", "sudo ls", "ssh host ls", "gh pr create", `echo bad > "${join(repo, "src", "a.ts")}"`]) {
				expect(published.checkCommand!(cmd, wt)).toBe(bashBlockReason(cmd, wt, [repo], [join(repo, ".git")]));
			}
		});
	});

	it("passes commonDir into published checkCommand so separate git dirs are protected", async () => {
		const [savedGitDir, savedGitWorkTree] = [process.env.GIT_DIR, process.env.GIT_WORK_TREE];
		const [extWorkTree, extCommonDir] = [join(root, "grant-ext-worktree"), join(root, "grant-ext-gitdir")];
		mkdirSync(extWorkTree, { recursive: true });
		mkdirSync(extCommonDir, { recursive: true });
		git(extCommonDir, "init", "--bare", "-q");
		for (const sub of [["herder", "worktrees", "w1"], ["herder", "runs", "r1"], ["worktrees", "wt1"]]) mkdirSync(join(extCommonDir, ...sub), { recursive: true });
		try {
			process.env.GIT_DIR = extCommonDir;
			process.env.GIT_WORK_TREE = extWorkTree;
			await withMockSelfdriveHost(extWorkTree, "selfdrive-grant-common-dir", "on test commonDir", (published) => {
				expect([published.toplevel, published.commonDir]).toEqual([extWorkTree, extCommonDir]);
				for (const cmd of [`echo bad > "${join(extCommonDir, "config")}"`, `chmod +x "${join(extCommonDir, "hooks", "pre-commit")}"`, `rm -f "${join(extCommonDir, "HEAD")}"`, `GIT_DIR="${extCommonDir}" git commit -m x`]) {
					expect(published.checkCommand!(cmd, outside)).toContain("would change your user's checkout");
				}
				for (const cmd of [`echo ok > "${join(extCommonDir, "herder", "worktrees", "w1", "file.ts")}"`, `echo ok > "${join(extCommonDir, "herder", "runs", "r1", "goal.md")}"`, `echo ok > "${join(extCommonDir, "worktrees", "wt1", "HEAD")}"`]) {
					expect(published.checkCommand!(cmd, outside)).toBeUndefined();
				}
			});
		} finally {
			if (savedGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = savedGitDir;
			if (savedGitWorkTree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = savedGitWorkTree;
		}
	});
});
