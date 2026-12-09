import * as fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createModule as createScratchModule, SESSION_LINK_TYPE } from "../index.ts";
import {
	allowProjectPath,
	denyProjectPath,
	ensureScratchClosure,
	evaluatePathAccess,
	extractAgentBrowserWriteTargets,
	extractAgentDesktopWriteTargets,
	inspectBashCommand,
	isSubpath,
	readProjectPolicy,
	resolveCanonicalPath,
	resolveGitCommonDirs,
} from "../policy.ts";
import {
	inspectScratchSafety,
	markSessionScratchClosed,
	pruneProjectsIndex,
	readProjectsIndex,
	readRegistry,
	registerProjectInIndex,
	releaseScratch,
	SCRATCH_LIMITS,
	type ScratchEntry,
	setScratchPin,
	syncScratchDirs,
	touchScratch,
} from "../registry.ts";
import { agentBrowserExternalPaths, agentDesktopExternalPaths, bashExternalWritePaths, bashWritePaths } from "./support/policy-helpers.ts";
import {
	assertAllowedUnprompted,
	assertBlockedAndPrompted,
	commitFile,
	createBareRemote,
	createScratchSandbox,
	ed,
	expectContains,
	git,
	initGitRepo,
	loadToolCallHandler,
	makeHandlerCtx,
	pinTempHome,
	type ScratchSandbox,
	sc,
	sh,
	type ToolCallHandler,
	w,
} from "./support/session-harness.ts";

let sb: ScratchSandbox;
beforeEach(async () => {
	sb = await createScratchSandbox("pi-workspace-test-");
});
afterEach(async () => sb.cleanup());

const getChildHooks = () => sb.host.childSessionHooks.list();
const expectBashExt = (cases: readonly [string, readonly string[]][]) => {
	for (const [cmd, expected] of cases) expect(bashExternalWritePaths(cmd, sb.projectCwd), cmd).toEqual(expected);
};
const expectBashAll = (cmds: readonly string[], expected: readonly string[]) => {
	for (const cmd of cmds) expect(bashExternalWritePaths(cmd, sb.projectCwd), cmd).toEqual(expected);
};
const expectTargets = (
	fn: (argv: readonly string[], cwd: string) => string[],
	cases: readonly (readonly [readonly string[], readonly string[]])[],
) => {
	for (const [argv, expected] of cases) expect(fn(argv, sb.projectCwd), JSON.stringify(argv)).toEqual(expected);
};
const expectSafety = async (entry: ScratchEntry, expected: Record<string, unknown>, opts?: Parameters<typeof inspectScratchSafety>[1]) =>
	expect(await inspectScratchSafety(entry, opts)).toMatchObject(expected);

describe("policy.ts — path canonicalization, access policy, and bash extraction", () => {
	it("creates <cwd>/.pi/scratch/.gitignore with '*' without touching <cwd>/.gitignore", async () => {
		const wsDir = await ensureScratchClosure(sb.projectCwd);
		expect(wsDir).toBe(sb.ws());
		expect(await readFile(path.join(wsDir, ".gitignore"), "utf8")).toBe("*\n");
		expect(fs.existsSync(path.join(sb.projectCwd, ".gitignore"))).toBe(false);
	});

	it("expands ~ and $HOME and resolves symlinks (including broken symlinks) escaping <cwd>", async () => {
		const homeTarget = path.join(resolveCanonicalPath(os.homedir()), "some-test-dir");
		expect([resolveCanonicalPath("~/some-test-dir"), resolveCanonicalPath("$HOME/some-test-dir")]).toEqual([homeTarget, homeTarget]);

		const [link, broken] = [path.join(sb.projectCwd, "escape-link"), path.join(sb.projectCwd, "broken-escape")];
		await Promise.all([symlink(sb.outsideDir, link), symlink(path.join(sb.outsideDir, "non-existent-target"), broken)]);
		const viaLink = resolveCanonicalPath(path.join(link, "nested", "file.txt"), sb.projectCwd);
		const viaBroken = resolveCanonicalPath(path.join(broken, "file.txt"), sb.projectCwd);
		expect(viaLink).toBe(path.join(resolveCanonicalPath(sb.outsideDir), "nested", "file.txt"));
		expect(viaBroken).toBe(path.join(resolveCanonicalPath(sb.outsideDir), "non-existent-target", "file.txt"));
		expect([isSubpath(sb.projectCwd, viaLink), isSubpath(sb.projectCwd, viaBroken)]).toEqual([false, false]);
	});

	it("evaluates path access for <cwd>, .pi/scratch, /tmp, symlinks, and allowed paths", async () => {
		for (const p of ["src/index.ts", ".pi/scratch/exp1/repo/file.ts", "/tmp/ephemeral-artifact.json"])
			expect(evaluatePathAccess({ targetPath: p, cwd: sb.projectCwd }).allowed, p).toBe(true);
		const denied = evaluatePathAccess({ targetPath: path.join(sb.outsideDir, "secret.txt"), cwd: sb.projectCwd });
		expect(denied.allowed).toBe(false);
		expect(denied.reason).toContain("outside the project working directory");
		expect(evaluatePathAccess({ targetPath: "~/projects/leaked-clone", cwd: sb.projectCwd }).allowed).toBe(false);

		const link = path.join(sb.projectCwd, "link-out");
		await symlink(sb.outsideDir, link);
		expect(evaluatePathAccess({ targetPath: path.join(link, "escape.txt"), cwd: sb.projectCwd }).allowed).toBe(false);

		const canonicalOut = await allowProjectPath(sb.projectCwd, sb.outsideDir);
		const policy = await readProjectPolicy(sb.projectCwd);
		expect(policy.allowedPaths).toContain(canonicalOut);
		const allowed = evaluatePathAccess({
			targetPath: path.join(sb.outsideDir, "secret.txt"),
			cwd: sb.projectCwd,
			projectAllowed: policy.allowedPaths,
		});
		expect(allowed.allowed).toBe(true);
		await denyProjectPath(sb.projectCwd, sb.outsideDir);
		expect((await readProjectPolicy(sb.projectCwd)).allowedPaths).not.toContain(canonicalOut);
	});

	it("validates .git file resolution without ../.. fallback and preserves linked worktree common-dir access", async () => {
		const check = (cwd: string, targetPath: string, expected: boolean) =>
			expect(evaluatePathAccess({ targetPath, cwd }).allowed, `${cwd} -> ${targetPath}`).toBe(expected);

		const [sepWork, sepGit] = [path.join(sb.sandboxRoot, "sep-work"), path.join(sb.outsideDir, "nested", "sep-git")];
		await mkdir(path.dirname(sepGit), { recursive: true });
		git(sb.sandboxRoot, ["init", `--separate-git-dir=${sepGit}`, sepWork]);
		expect(resolveGitCommonDirs(sepWork)).toEqual([resolveCanonicalPath(sepGit)]);
		check(sepWork, path.join(sepGit, "refs", "heads", "main"), true);
		check(sepWork, path.join(sb.outsideDir, "secret.txt"), false);
		check(sepWork, path.join(sb.outsideDir, "nested", "sibling.txt"), false);

		const [forgedWork, nonGit] = [path.join(sb.sandboxRoot, "forged-work"), path.join(sb.outsideDir, "deep", "plain-dir")];
		await Promise.all([mkdir(forgedWork, { recursive: true }), mkdir(nonGit, { recursive: true })]);
		await writeFile(path.join(forgedWork, ".git"), `gitdir: ${nonGit}\n`, "utf8");
		expect(resolveGitCommonDirs(forgedWork)).toEqual([]);
		check(forgedWork, path.join(nonGit, "file.txt"), false);
		check(forgedWork, path.join(sb.outsideDir, "secret.txt"), false);

		const fakeWt = path.join(sb.outsideDir, "fake-meta", "wt");
		await mkdir(fakeWt, { recursive: true });
		await Promise.all([
			writeFile(path.join(fakeWt, "HEAD"), "ref: refs/heads/main\n", "utf8"),
			writeFile(path.join(fakeWt, "commondir"), "../..\n", "utf8"),
			writeFile(path.join(forgedWork, ".git"), `gitdir: ${fakeWt}\n`, "utf8"),
		]);
		expect(resolveGitCommonDirs(forgedWork)).toEqual([]);
		check(forgedWork, path.join(fakeWt, "index"), false);
		check(forgedWork, path.join(sb.outsideDir, "secret.txt"), false);

		const symlinkWork = path.join(sb.sandboxRoot, "symlink-git-work");
		await mkdir(symlinkWork, { recursive: true });
		await symlink(nonGit, path.join(symlinkWork, ".git"));
		expect(resolveGitCommonDirs(symlinkWork)).toEqual([]);
		check(symlinkWork, path.join(nonGit, "file.txt"), false);

		const mainRepo = path.join(sb.outsideDir, "main-repo");
		initGitRepo(mainRepo);
		commitFile(mainRepo, "README.md", "hello\n");
		const linkedWt = path.join(sb.sandboxRoot, "linked-wt");
		git(mainRepo, ["worktree", "add", "-b", "wt-branch", linkedWt, "HEAD"]);
		const linkedSub = path.join(linkedWt, "nested", "sub");
		await mkdir(linkedSub, { recursive: true });
		const mainGit = resolveCanonicalPath(path.join(mainRepo, ".git"));
		const wtGit = resolveCanonicalPath(path.join(mainRepo, ".git", "worktrees", "linked-wt"));
		expect(resolveGitCommonDirs(linkedWt)).toEqual([wtGit, mainGit]);
		expect(resolveGitCommonDirs(linkedSub)).toEqual([wtGit, mainGit]);
		check(linkedWt, path.join(wtGit, "index"), true);
		check(linkedWt, path.join(mainGit, "refs", "heads", "wt-branch"), true);
		check(linkedSub, path.join(mainGit, "objects", "pack"), true);
		check(linkedWt, path.join(mainRepo, "README.md"), false);
		check(linkedWt, path.join(sb.outsideDir, "secret.txt"), false);
	});

	it("extracts external write targets from bash commands while permitting internal and /tmp writes", () => {
		const out = resolveCanonicalPath(sb.outsideDir);
		const o = (...parts: string[]) => path.join(out, ...parts);
		const d = sb.outsideDir;
		expectBashExt([
			["mkdir -p ~/projects/new-repo", [resolveCanonicalPath("~/projects/new-repo", sb.projectCwd)]],
			[`git clone https://github.com/example/repo.git ${d}/repo`, [o("repo")]],
			["git worktree add ../wt-leak HEAD", [path.join(resolveCanonicalPath(sb.sandboxRoot), "wt-leak")]],
			[`cd ${d} && touch created.txt`, [o("created.txt")]],
			[`echo "hello" > ${d}/out.log`, [o("out.log")]],
			[`dd if=/dev/zero of=${d}/disk.img`, [o("disk.img")]],
			[`tar -czf ${d}/out.tgz src`, [o("out.tgz")]],
			[`tar cf ${d}/out.tar src`, [o("out.tar")]],
		]);
		expectBashAll(
			[
				`tar -xzf archive.tgz -C ${d}`,
				`tar xf archive.tar --directory=${d}`,
				`unzip archive.zip -d ${d}`,
				`npm install --prefix ${d}`,
				`pnpm -C ${d} install`,
				`yarn --cwd ${d} add left-pad`,
			],
			[out],
		);
		expectBashAll(
			[
				`tar -xzf ${d}/in.tgz`,
				`tar -cf out.tar -C ${d} .`,
				"dd if=/dev/zero of=/dev/null count=1",
				"mkdir -p .pi/scratch/exp1 && git clone https://github.com/example/repo.git .pi/scratch/exp1/repo",
				"echo 'temp' > /tmp/pi-temp-test.txt",
				`ls -la ${d} && git -C ${d} status`,
			],
			[],
		);
	});

	it("treats ssh remote commands and heredoc bodies as data unless a local shell reads them", () => {
		const out = resolveCanonicalPath(sb.outsideDir);
		const d = sb.outsideDir;
		expectBashAll(
			[
				`ssh host "mkdir -p ${d}/x"`,
				`ssh host echo hi \\> ${d}/motd`,
				`echo ">" ${d}/x "a>${d}/y"`,
				`ssh host <<'EOF'\nmkdir -p ${d}/x\ncd ${d}\ntouch built\nEOF`,
				`ssh -p 2222 user@host bash -s <<EOF\nrm -rf ${d}/old\nEOF`,
				`cat <<'EOF' | ssh host bash\necho done >> ${d}/log\nEOF`,
				`cat > lab.sh <<'EOS'\npython3 ~/n3/summary.py "$tag" >> ${d}/results.txt\nEOS\nscp lab.sh host:`,
				`python3 - <<-PY\n\topen("${d}/x", "w") > 0\n\tPY`,
				`ssh host bash <<< "touch ${d}/x"`,
			],
			[],
		);
		expectBashExt([
			[`ssh host 'cat /etc/hosts' > ${d}/hosts`, [path.join(out, "hosts")]],
			[`cat > ${d}/conf <<EOF\nkey=1\nEOF`, [path.join(out, "conf")]],
			[`ssh host <<EOF\nls\nEOF\ntouch ${d}/after`, [path.join(out, "after")]],
			[`bash <<'EOF'\nmkdir -p ${d}/x\nEOF`, [path.join(out, "x")]],
			[`cat <<EOF | sudo sh\ntouch ${d}/y\nEOF`, [path.join(out, "y")]],
			[`echo $((1 << 2))\ntouch ${d}/z`, [path.join(out, "z")]],
			[`bash <<< "touch ${d}/s"`, [path.join(out, "s")]],
			[`cat <<EOF\n$(touch ${d}/e)\nEOF`, [path.join(out, "e")]],
		]);
	});

	it("inspects compound commands, subshell cd scope, and redirect operators through the bash AST", () => {
		const out = resolveCanonicalPath(sb.outsideDir);
		const o = (n: string) => path.join(out, n);
		const d = sb.outsideDir;
		expectBashExt([
			[`for a in x y; do touch ${d}/$a; done`, [o("$a")]],
			[`if true; then mkdir ${d}/d; fi`, [o("d")]],
			[`cd ${d}; for a in arm x86; do nohup make > build-$a.log 2>&1 < /dev/null & done`, [o("build-$a.log")]],
			[`(cd ${d}; touch a); touch b`, [o("a")]],
			[`{ cd ${d}; } > log; touch c`, [o("c")]],
			[`echo hi >| ${d}/f; make &> ${d}/g; make >${d}/h 2>&1`, ["f", "g", "h"].map(o)],
		]);
		expectBashAll(
			[
				"make 2>&1 >&2 >&- > /dev/stderr",
				"for p in 1 2; do (exec 3<>/dev/tcp/127.0.0.1/$p) 2>/dev/null && echo open; done",
				'n=$(for d in a b; do [ -n "$(git -C $d status 2>/dev/null)" ] && echo y; done | wc -l)',
			],
			[],
		);
	});

	it("normalizes explicit command paths and extracts target-directory and -C flags without affecting read-only commands", () => {
		const [out, proj] = [resolveCanonicalPath(sb.outsideDir), resolveCanonicalPath(sb.projectCwd)];
		const o = (...parts: string[]) => path.join(out, ...parts);
		const d = sb.outsideDir;
		expectBashExt([
			[`/bin/rm -rf ${d}/old`, [o("old")]],
			[`/bin/rmdir ${d}/empty`, [o("empty")]],
			[`/bin/mv local.txt ${d}/moved.txt`, [o("moved.txt")]],
			[`/usr/bin/git clone https://github.com/example/repo.git ${d}/repo`, [o("repo")]],
			[`/usr/bin/cp local.txt ${d}/copied.txt`, [o("copied.txt")]],
			[`/usr/bin/ln -s local.txt ${d}/link.txt`, [o("link.txt")]],
			[`/usr/bin/install local.txt ${d}/bin/app`, [o("bin", "app")]],
			[`/usr/bin/tee ${d}/out.log`, [o("out.log")]],
			[`/bin/mkdir -p ${d}/dir`, [o("dir")]],
			[`/usr/bin/touch ${d}/file.txt`, [o("file.txt")]],
			[`/bin/dd if=/dev/zero of=${d}/disk.img`, [o("disk.img")]],
			[`/usr/local/bin/cargo init ${d}/crate`, [o("crate")]],
			[`sudo /bin/rm -rf ${d}/wrapped`, [o("wrapped")]],
			[`mv --target-directory=./local ${d}/src.txt`, [o("src.txt")]],
			[`mv -t${d}/dst ${d}/src.txt`, [o("src.txt"), o("dst")]],
			[`git -C${d} clone https://github.com/example/repo.git`, [o("repo")]],
			[`git -C${d} worktree add wt HEAD`, [o("wt")]],
			[`git -C${d} -Csub init`, [o("sub")]],
			[`tar -xzf archive.tgz -C${d} -Csub`, [out, o("sub")]],
			[`tar -czf${d}/out.tgz src`, [o("out.tgz")]],
		]);
		expectBashAll(
			[
				`/usr/bin/git -C${d} init`,
				`/usr/bin/tar -xzf archive.tgz -C${d}`,
				`/usr/bin/unzip archive.zip -d${d}`,
				`/usr/local/bin/npm install --prefix ${d}`,
				`env -u FOO /bin/mv -t${d} local.txt`,
				`cd ${d} && /usr/bin/tar -xzf /tmp/in.tgz`,
				...[`--target-directory=${d}`, `--target-directory ${d}`, `-t ${d}`, `-t${d}`, `-ft${d}`].map((f) => `mv ${f} local.txt`),
				`/bin/mv --target-directory=${d} local.txt`,
				`mv -t${d} -- -weird`,
				...[`-t${d}`, `-t ${d}`, `--target-directory=${d}`, `--target-directory ${d}`].map((f) => `cp ${f} local.txt`),
				`cp -rt${d} src`,
				`/usr/bin/cp -t${d} local.txt`,
				`ln -s -t${d} local.txt`,
				`ln -sft${d} local.txt`,
				`/usr/bin/ln -s -t${d} local.txt`,
				...["install", "install -D -m0755", "install -oroot -m0755", "/usr/bin/install"].map((p) => `${p} -t${d} local.txt`),
				`git -C${d} init`,
				`tar -xzf archive.tgz -C${d}`,
				`tar -C${d} -xzf archive.tgz`,
				`tar -xC${d} -f archive.tgz`,
				"tar -xzf archive.tgz -C../outside",
				`tar xf archive.tar --directory ${d}`,
			],
			[out],
		);
		expectBashAll(
			[
				`/bin/ls -la ${d}`,
				`/bin/cat ${d}/notes.txt`,
				`/usr/bin/git -C${d} status`,
				`/usr/bin/git -C ${d} diff`,
				`git -C${d} log -1`,
				`/usr/bin/tar -xzf ${d}/in.tgz`,
				`/usr/bin/tar -cf out.tar -C${d} .`,
				`tar -tzf ${d}/in.tgz`,
				`cp -a ${d}/src ./local`,
				`cp -t./local ${d}/src`,
				"cp -S.txt local.txt ./dest",
				"install -oroot -m0755 local.txt ./dest",
				"mv local1.txt local2.txt",
				"mv -t./local local1.txt",
			],
			[],
		);
		for (const cmd of ["/bin/rm -rf .pi/scratch/temp-ws", "/bin/rmdir .pi/scratch/temp-ws"])
			expect(inspectBashCommand(cmd, sb.projectCwd).writeTargets).toEqual([{ path: sb.ws("temp-ws"), deletes: true }]);
		expect(bashWritePaths("mv --target-directory=.pi/scratch/ws1 local.txt", sb.projectCwd)).toEqual([
			path.join(proj, "local.txt"),
			sb.ws("ws1"),
		]);
	});
});

describe("registry.ts & gc.ts — workspace lifecycle, safety classification, and garbage collection", () => {
	async function cloneWs(remote: string, name: string, sub?: string) {
		const { entry } = await sb.touch({ name });
		const target = sub ? path.join(entry.path, sub) : entry.path;
		git(sb.projectCwd, ["clone", remote, target]);
		git(target, ["config", "user.email", "test@example.com"]);
		git(target, ["config", "user.name", "Test User"]);
		return entry;
	}

	it("tracks workspaces, classifies PINNED / ACTIVE / SAFE / REVIEW accurately, and runs GC", async () => {
		const { entry: emptyEntry } = await sb.touch({ name: "empty-ws", purpose: "empty scratch" });
		await expectSafety(emptyEntry, { status: "SAFE", reasons: ["empty scratch directory"] });

		const { entry: pinnedEntry } = await sb.touch({ name: "pinned-ws", pinned: true });
		await writeFile(path.join(pinnedEntry.path, "important.txt"), "keep me", "utf8");
		await expectSafety(pinnedEntry, { status: "PINNED", reasons: ["pinned"] });

		const { entry: activeSess } = await sb.touch({ name: "active-session-ws", sessionId: "sess-live" });
		await expectSafety(activeSess, { status: "ACTIVE" }, { activeSessionIds: new Set(["sess-live"]) });

		const { entry: activePid } = await sb.touch({ name: "active-pid-ws", pid: process.ppid });
		await expectSafety(activePid, { status: "ACTIVE", reasons: [`owning process (pid ${process.ppid}) is still running`] });

		const { entry: ttlEntry } = await sb.touch({ name: "ttl-ws", ttlMs: 3600_000, now: new Date(1000) });
		await expectSafety(ttlEntry, { status: "ACTIVE", reasons: ["within retention TTL"] }, { now: 2000 });

		const released = await releaseScratch(sb.projectCwd, "active-pid-ws", undefined, sb.agentDir);
		expect(released?.releasedAt).toBeDefined();
		await expectSafety(released!, { status: "SAFE" });

		const { entry: nonGitEntry } = await sb.touch({ name: "non-git-ws" });
		await writeFile(path.join(nonGitEntry.path, "notes.md"), "# draft\n", "utf8");
		await expectSafety(nonGitEntry, { status: "REVIEW", reasons: expect.arrayContaining(["contains non-git files"]) });

		const { entry: localGit } = await sb.touch({ name: "local-git-ws" });
		initGitRepo(localGit.path);
		commitFile(localGit.path, "README.md", "local only\n");
		await expectSafety(localGit, { status: "REVIEW", reasons: expect.arrayContaining(["local git repository with no remote"]) });

		const bareRemote = createBareRemote(sb.sandboxRoot, "remote-origin");
		const cloneEntry = await cloneWs(bareRemote, "clean-clone-ws", "repo");
		await expectSafety(cloneEntry, { status: "SAFE", reasons: ["clean git scratch directory with all commits backed up"] });

		const dirtyClone = await cloneWs(bareRemote, "dirty-clone-ws");
		await writeFile(path.join(dirtyClone.path, "untracked.txt"), "dirty\n", "utf8");
		await expectSafety(dirtyClone, { status: "REVIEW", reasons: expect.arrayContaining(["uncommitted or untracked changes"]) });

		const unpushed = await cloneWs(bareRemote, "unpushed-clone-ws");
		commitFile(unpushed.path, "new-feature.ts", "export const x = 1;\n");
		await expectSafety(unpushed, { status: "REVIEW", reasons: expect.arrayContaining(["unpushed local commits"]) });

		const stashed = await cloneWs(bareRemote, "stash-clone-ws");
		await writeFile(path.join(stashed.path, "README.md"), "modified for stash\n", "utf8");
		git(stashed.path, ["stash", "push", "-m", "wip"]);
		await expectSafety(stashed, { status: "REVIEW", reasons: expect.arrayContaining(["git stash entries present"]) });

		initGitRepo(sb.projectCwd);
		commitFile(sb.projectCwd, "main.ts", "console.log('main');\n");
		const [cleanWt, unmergedWt] = [sb.ws("clean-wt"), sb.ws("unmerged-wt")];
		git(sb.projectCwd, ["worktree", "add", "-b", "clean-wt-branch", cleanWt, "HEAD"]);
		git(sb.projectCwd, ["worktree", "add", "-b", "unmerged-wt-branch", unmergedWt, "HEAD"]);
		git(unmergedWt, ["config", "user.email", "test@example.com"]);
		git(unmergedWt, ["config", "user.name", "Test User"]);
		commitFile(unmergedWt, "wt-only.ts", "export const wt = true;\n");
		const synced = await syncScratchDirs(sb.projectCwd, undefined, sb.agentDir);
		await expectSafety(synced.find((e) => e.name === "clean-wt")!, {
			isWorktree: true,
			worktreeMainRepo: resolveCanonicalPath(sb.projectCwd),
			status: "SAFE",
		});
		await expectSafety(synced.find((e) => e.name === "unmerged-wt")!, {
			status: "REVIEW",
			reasons: expect.arrayContaining(["unmerged or unpushed commits in worktree"]),
		});

		const dryGc = await sb.gc({ dryRun: true, activeSessionIds: new Set(["sess-live"]), now: 2000 });
		expect(dryGc.dryRun).toBe(true);
		expect(dryGc.removed.map((r) => r.entry.name).sort()).toEqual(["active-pid-ws", "clean-clone-ws", "clean-wt", "empty-ws"]);
		expect([fs.existsSync(emptyEntry.path), fs.existsSync(cleanWt)]).toEqual([true, true]);

		const realGc = await sb.gc({
			activeSessionIds: new Set(["sess-live"]),
			now: 2000,
			confirmReview: async (r) => (r.entry.name === "non-git-ws" ? "pin" : r.entry.name === "dirty-clone-ws" ? "remove" : "skip"),
		});
		expect(realGc.removed.map((r) => r.entry.name).sort()).toEqual([
			"active-pid-ws",
			"clean-clone-ws",
			"clean-wt",
			"dirty-clone-ws",
			"empty-ws",
		]);
		expect(realGc.pinned.map((r) => r.entry.name)).toEqual(["non-git-ws"]);
		expect([
			fs.existsSync(emptyEntry.path),
			fs.existsSync(cleanWt),
			fs.existsSync(dirtyClone.path),
			fs.existsSync(nonGitEntry.path),
		]).toEqual([false, false, false, true]);
		expect(git(sb.projectCwd, ["worktree", "list"])).not.toContain("clean-wt");
	}, 15_000);

	it("prunes missing project closures from <agentDir>/scratch-index.json", async () => {
		const ephemeral = path.join(sb.sandboxRoot, "ephemeral-project");
		await touchScratch(ephemeral, { name: "temp-ws" }, sb.agentDir);
		await sb.touch({ name: "keep-ws" });
		expect(await readProjectsIndex(sb.agentDir)).toEqual(
			expect.arrayContaining([resolveCanonicalPath(ephemeral), resolveCanonicalPath(sb.projectCwd)]),
		);

		await rm(ephemeral, { recursive: true, force: true });
		expect(await pruneProjectsIndex(sb.agentDir)).toEqual({
			removed: [resolveCanonicalPath(ephemeral)],
			kept: [resolveCanonicalPath(sb.projectCwd)],
		});

		await sb.touch({ name: "sess-ws", sessionId: "s-close" });
		await markSessionScratchClosed(sb.projectCwd, "s-close", new Date(5000), sb.agentDir);
		expect((await readRegistry(sb.projectCwd)).find((e) => e.name === "sess-ws")?.closedAt).toBe(new Date(5000).toISOString());
		expect((await setScratchPin(sb.projectCwd, "keep-ws", true, sb.agentDir))?.pinned).toBe(true);
		await registerProjectInIndex(sb.projectCwd, sb.agentDir);

		for (const bad of ["../escape", "nested/name", ".hidden"])
			await expect(sb.touch({ name: bad })).rejects.toThrow(/Invalid scratch name/);

		const mixedWs = await cloneWs(
			createBareRemote(sb.sandboxRoot, "mixed-origin", { "index.ts": "export default 1;\n" }),
			"mixed-ws",
			"repo",
		);
		await writeFile(path.join(mixedWs.path, "stray.txt"), "outside git repo\n", "utf8");
		await expectSafety(mixedWs, { status: "REVIEW", reasons: expect.arrayContaining(["contains files outside git repositories"]) });
	});

	it("classifies git workspaces with untracked gitignored files as REVIEW and keeps clean pushed clones SAFE", async () => {
		const remote = createBareRemote(sb.sandboxRoot, "ignored-origin", { ".gitignore": ".env\noutputs/\n", "README.md": "tracked\n" });

		const ignoredFile = await cloneWs(remote, "ignored-file-ws");
		await writeFile(path.join(ignoredFile.path, ".env"), "API_KEY=secret\n", "utf8");
		await expectSafety(ignoredFile, { status: "REVIEW", reasons: ["gitignored files present"] });

		const ignoredDir = await cloneWs(remote, "ignored-dir-ws");
		await mkdir(path.join(ignoredDir.path, "outputs"), { recursive: true });
		await writeFile(path.join(ignoredDir.path, "outputs", "result.json"), '{"ok":true}\n', "utf8");
		await expectSafety(ignoredDir, { status: "REVIEW", reasons: ["gitignored files present"] });

		const bothWs = await cloneWs(remote, "both-dirty-and-ignored-ws");
		await Promise.all([
			writeFile(path.join(bothWs.path, ".env"), "API_KEY=secret\n", "utf8"),
			writeFile(path.join(bothWs.path, "scratch.txt"), "untracked\n", "utf8"),
		]);
		await expectSafety(bothWs, {
			status: "REVIEW",
			reasons: expect.arrayContaining(["uncommitted or untracked changes", "gitignored files present"]),
		});

		const cleanWs = await cloneWs(remote, "truly-clean-ws");
		await expectSafety(cleanWs, { status: "SAFE", reasons: ["clean git scratch directory with all commits backed up"] });

		const gc = await sb.gc();
		expect(gc.removed.map((r) => r.entry.name)).toEqual(["truly-clean-ws"]);
		expect(gc.kept.map((r) => r.entry.name).sort()).toEqual(["both-dirty-and-ignored-ws", "ignored-dir-ws", "ignored-file-ws"]);
		expect(fs.existsSync(cleanWs.path)).toBe(false);
		expect(fs.existsSync(path.join(ignoredFile.path, ".env"))).toBe(true);
		expect(fs.existsSync(path.join(ignoredDir.path, "outputs", "result.json"))).toBe(true);
	});
});

describe("index.ts — Pi session integration, tool_call enforcement, child propagation, tool & /workspace command", () => {
	it("AC-1 initializes .pi/scratch/.gitignore, injects the workspace system prompt section, and manages child-session hooks across sessions", async () => {
		const [h1, h2] = [await sb.startSession({ mode: "rpc" }), await sb.startSession({ mode: "tui" })];
		try {
			const hooks = getChildHooks().filter((h) => h.name === "scratch");
			expect(await readFile(sb.ws(".gitignore"), "utf8")).toBe("*\n");
			expect(fs.existsSync(path.join(sb.projectCwd, ".gitignore"))).toBe(false);
			expect([hooks.length, typeof hooks[0]!.extensionFactory]).toEqual([1, "function"]);

			await h1.session.prompt("hello rpc");
			await h2.session.prompt("hello tui");
			for (const sys of [h1.capturedSystems[0], h2.capturedSystems[0]])
				expectContains(sys, ["<scratch>", `${sb.projectCwd}/.pi/scratch/<name>`, "/tmp"]);
			expect([h1.errors, h2.errors]).toEqual([[], []]);

			await sb.touch({ name: "s1-ws", sessionId: h1.session.sessionId });
			await h1.dispose();
			expect(getChildHooks().some((h) => h.name === "scratch")).toBe(true);
			expect((await readRegistry(sb.projectCwd)).find((e) => e.name === "s1-ws")?.closedAt).toBeDefined();
		} finally {
			await h1.dispose().catch(() => {});
			await h2.dispose().catch(() => {});
		}
		expect(getChildHooks().some((h) => h.name === "scratch")).toBe(false);
	});

	it("AC-1 & AC-2 allows write, edit, and bash inside <cwd>, <cwd>/.pi/scratch/<name>, and /tmp without prompting or touching <cwd>/.gitignore", async () => {
		const tmpDir = await mkdtemp(path.join(resolveCanonicalPath("/tmp"), "pi-ws-allowed-tmp-"));
		try {
			await sb.withSession(async (h) => {
				await rm(sb.ws(".gitignore"), { force: true });
				const [cwdFile, wsFile, wsBashDir, tmpFile] = [
					path.join(sb.projectCwd, "src", "feature.ts"),
					sb.ws("side-exp", "notes.txt"),
					sb.ws("bash-exp"),
					path.join(tmpDir, "ephemeral.txt"),
				];
				await h.runTurns([
					[w(cwdFile, "export const v = 1;\n"), w(wsFile, "workspace draft v1\n"), w(tmpFile, "tmp draft v1\n")],
					[ed(cwdFile, "v = 1", "v = 2"), ed(wsFile, "draft v1", "draft v2"), ed(tmpFile, "tmp draft v1", "tmp draft v2")],
					sh(
						`mkdir -p "${wsBashDir}" && echo "bash-ws" > "${wsBashDir}/out.txt" && echo "// bash" >> "${cwdFile}" && echo "tmp-bash" >> "${tmpFile}"`,
					),
				]);
				expect(h.ui.prompts).toEqual([]);
				expect(await readFile(cwdFile, "utf8")).toBe("export const v = 2;\n// bash\n");
				expect(await readFile(wsFile, "utf8")).toBe("workspace draft v2\n");
				expect(await readFile(path.join(wsBashDir, "out.txt"), "utf8")).toBe("bash-ws\n");
				expect(await readFile(tmpFile, "utf8")).toBe("tmp draft v2\ntmp-bash\n");
				expect(await readFile(sb.ws(".gitignore"), "utf8")).toBe("*\n");
				expect(fs.existsSync(path.join(sb.projectCwd, ".gitignore"))).toBe(false);

				await writeFile(path.join(sb.projectCwd, ".gitignore"), "dist/\n", "utf8");
				await rm(sb.ws(".gitignore"), { force: true });
				await h.runTurns([w(sb.ws("side-exp-2", "file.txt"), "ok\n")]);
				expect(await readFile(sb.ws(".gitignore"), "utf8")).toBe("*\n");
				expect(await readFile(path.join(sb.projectCwd, ".gitignore"), "utf8")).toBe("dist/\n");
				expect((await readRegistry(sb.projectCwd)).map((e) => e.name).sort()).toEqual(["bash-exp", "side-exp", "side-exp-2"]);
				expect(h.errors).toEqual([]);
			});
		} finally {
			await rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("AC-2 enforces interactive approval choices (Deny, Allow once, Allow for this session, Allow for this project) and child/non-UI blocking across write, edit, bash, and symlinks", async () => {
		const choices: string[] = [];
		const parent = await sb.startSession({ selectHandler: async () => choices.shift() ?? "Deny" });
		const { restore: restoreHome } = await pinTempHome(path.join(sb.sandboxRoot, "home"));

		try {
			const linkOut = path.join(sb.projectCwd, "escape-symlink");
			await symlink(sb.outsideDir, linkOut);
			const existing = path.join(sb.outsideDir, "existing.txt");
			await writeFile(existing, "original line\n", "utf8");
			const homeTarget = `~/projects/pi-workspace-unapproved-${Date.now()}`;

			// 1. Deny
			choices.push("Deny", "Deny", "Deny", "Deny");
			const [deniedWrite, deniedLink] = [path.join(sb.outsideDir, "denied-write.txt"), path.join(linkOut, "denied-symlink.txt")];
			await parent.runTurns([
				[
					w(deniedWrite, "nope"),
					ed(existing, "original line", "mutated line"),
					sh(`mkdir -p ${homeTarget}`),
					w(deniedLink, "symlink escape"),
				],
			]);
			expect(parent.ui.prompts).toHaveLength(4);
			for (const p of parent.ui.prompts)
				expect(p.options).toEqual(["Allow once", "Allow for this session", "Allow for this project", "Deny"]);
			expect(fs.existsSync(deniedWrite)).toBe(false);
			expect(await readFile(existing, "utf8")).toBe("original line\n");
			expect(fs.existsSync(resolveCanonicalPath(homeTarget, sb.projectCwd))).toBe(false);
			expect(fs.existsSync(path.join(sb.outsideDir, "denied-symlink.txt"))).toBe(false);
			const errs = parent
				.toolResults()
				.filter((r) => r.isError)
				.map((r) => r.text);
			expect(errs.length).toBeGreaterThanOrEqual(4);
			for (const t of errs) expectContains(t, ["Blocked write outside project working directory", `${sb.ws()}/<name>`, "/tmp"]);

			// 2. Allow once
			const onceDir = path.join(sb.sandboxRoot, "once-outside");
			await mkdir(onceDir, { recursive: true });
			const onceFile = path.join(onceDir, "once.txt");
			choices.push("Allow once", "Deny");
			const p0 = parent.ui.prompts.length;
			await parent.runTurns([w(onceFile, "allowed once\n"), ed(onceFile, "allowed once", "second edit denied")]);
			expect([parent.ui.prompts.length, await readFile(onceFile, "utf8")]).toEqual([p0 + 2, "allowed once\n"]);

			// 3. Allow for this session
			choices.push("Allow for this session");
			const [sessFile, sessBash, sessLink] = [
				path.join(sb.outsideDir, "session-allowed.txt"),
				path.join(sb.outsideDir, "session-bash.txt"),
				path.join(linkOut, "session-via-link.txt"),
			];
			const p1 = parent.ui.prompts.length;
			await parent.runTurns([
				w(sessFile, "v1\n"),
				[ed(sessFile, "v1", "v2"), sh(`echo "from bash" > "${sessBash}"`), w(sessLink, "via symlink\n")],
			]);
			expect(parent.ui.prompts.length).toBe(p1 + 3);
			expect(await readFile(sessFile, "utf8")).toBe("v2\n");
			expect([fs.existsSync(sessBash), fs.existsSync(path.join(sb.outsideDir, "session-via-link.txt"))]).toEqual([false, false]);
			expect((await readProjectPolicy(sb.projectCwd)).allowedPaths).toEqual([]);

			// 4. Child sessions
			const hooks = getChildHooks().map((h) => h.extensionFactory);
			const unapprovedDir = path.join(sb.sandboxRoot, "unapproved-other");
			await mkdir(unapprovedDir, { recursive: true });
			const unapprovedExisting = path.join(unapprovedDir, "existing.txt");
			await writeFile(unapprovedExisting, "keep\n", "utf8");

			await sb.withSession(
				{
					sessionManager: SessionManager.create(sb.projectCwd, sb.sessionDir, { parentSession: parent.session.sessionFile }),
					binding: "child",
					useScratchExtension: false,
					extraFactories: hooks,
				},
				async (child1) => {
					const [blockedWrite, blockedBash] = [path.join(unapprovedDir, "blocked-write.txt"), path.join(unapprovedDir, "blocked-bash.txt")];
					await child1.runTurns([
						[w(sessFile, "child ok\n"), w(blockedWrite, "no"), ed(unapprovedExisting, "keep", "mut"), sh(`touch "${blockedBash}"`)],
					]);
					const c1Errs = child1.toolResults().filter((r) => r.isError);
					expect(child1.ui.prompts).toEqual([]);
					expect(await readFile(sessFile, "utf8")).toBe("child ok\n");
					expect([fs.existsSync(blockedWrite), fs.existsSync(blockedBash), c1Errs.length]).toEqual([false, false, 3]);
					expect(await readFile(unapprovedExisting, "utf8")).toBe("keep\n");
					for (const e of c1Errs) expect(e.text).toContain(sb.ws());
				},
			);

			const cm2 = SessionManager.create(sb.projectCwd, sb.sessionDir, { parentSession: parent.session.sessionFile });
			cm2.appendCustomEntry(SESSION_LINK_TYPE, {
				kind: "subagent",
				parentSessionId: parent.session.sessionId,
				parentSessionFile: parent.session.sessionFile,
			});
			await sb.withSession(
				{ sessionManager: cm2, mode: "rpc", selectHandler: async () => "Allow once", useScratchExtension: false, extraFactories: hooks },
				async (child2) => {
					const linkBlocked = path.join(unapprovedDir, "link-blocked.txt");
					await child2.runTurns([w(linkBlocked, "no")]);
					expect([child2.ui.prompts, fs.existsSync(linkBlocked)]).toEqual([[], false]);
					expect(child2.toolResults().find((r) => r.isError)?.text).toContain(sb.ws());
				},
			);

			// 5. Allow for this project
			const projDir = path.join(sb.sandboxRoot, "project-allowed-ext");
			await mkdir(projDir, { recursive: true });
			const projFile = path.join(projDir, "shared.txt");
			choices.push("Allow for this project");
			const p2 = parent.ui.prompts.length;
			await parent.runTurns([w(projFile, "project v1\n")]);
			expect(parent.ui.prompts.length).toBe(p2 + 1);
			expect((await readProjectPolicy(sb.projectCwd)).allowedPaths).toEqual([resolveCanonicalPath(projFile)]);

			await sb.withSession(async (later) => {
				const laterBash = path.join(projDir, "later-bash.txt");
				await later.runTurns([[ed(projFile, "project v1", "project v2"), sh(`echo "later" > "${laterBash}"`)]]);
				expect(later.prompts).toEqual([`Allow write outside project (${resolveCanonicalPath(laterBash)})?`]);
				expect([await readFile(projFile, "utf8"), fs.existsSync(laterBash)]).toEqual(["project v2\n", false]);
			});
		} finally {
			await parent.dispose();
			restoreHome();
		}
	});

	it("AC-3 & AC-4 supports the workspace tool (create, list, pin, unpin, release) and /workspace commands (list, allow, deny, pin, unpin, gc, gc --dry-run, gc --all, and interactive REVIEW prompts)", async () => {
		const gcChoices: string[] = [];
		await sb.withSession({ selectHandler: async () => gcChoices.shift() ?? "Keep for now" }, async (h) => {
			await h.runTurns([
				sc("create", { name: "exp-alpha", purpose: "benchmarking", ttlHours: 1 }),
				sc("pin", { name: "exp-alpha" }),
				sc("list"),
				sc("unpin", { name: "exp-alpha" }),
				sc("release", { name: "exp-alpha" }),
				sc("list"),
			]);
			const outputs = h.toolResults().map((r) => r.text);
			for (const s of [
				'Scratch "exp-alpha" ready',
				'Pinned scratch "exp-alpha"',
				"- exp-alpha [PINNED] (pinned)",
				'Unpinned scratch "exp-alpha"',
				'Released and removed scratch "exp-alpha"',
				"No scratch directories in",
			])
				expect(
					outputs.some((t) => t.includes(s)),
					s,
				).toBe(true);
			expect((await readRegistry(sb.projectCwd)).some((e) => e.name === "exp-alpha")).toBe(false);
			expect(fs.existsSync(sb.ws("exp-alpha"))).toBe(false);

			await sb.touch({ name: "exp-alpha" });
			initGitRepo(sb.projectCwd);
			commitFile(sb.projectCwd, "index.ts", "export const main = true;\n");
			const wtPath = sb.ws("exp-wt");
			git(sb.projectCwd, ["worktree", "add", "-b", "exp-wt-branch", wtPath, "HEAD"]);

			const { entry: dirtyPin } = await sb.touch({ name: "exp-dirty-pin", purpose: "keep via pin" });
			await writeFile(path.join(dirtyPin.path, "draft.txt"), "unfinished work\n", "utf8");
			const { entry: dirtyRm } = await sb.touch({ name: "exp-dirty-remove", purpose: "remove on review" });
			await writeFile(path.join(dirtyRm.path, "scratch.txt"), "throwaway\n", "utf8");

			await h.session.prompt("/scratch list");
			expectContains(h.notes.at(-1), ["exp-alpha: SAFE", "exp-wt: SAFE", "exp-dirty-pin: REVIEW", "exp-dirty-remove: REVIEW"]);

			await h.session.prompt(`/scratch allow ${sb.outsideDir}`);
			expect(h.notes.at(-1)).toContain("Allowed external path:");
			expect((await readProjectPolicy(sb.projectCwd)).allowedPaths).toContain(resolveCanonicalPath(sb.outsideDir));
			await h.session.prompt(`/scratch deny ${sb.outsideDir}`);
			expect(h.notes.at(-1)).toContain("Denied external path:");
			expect((await readProjectPolicy(sb.projectCwd)).allowedPaths).not.toContain(resolveCanonicalPath(sb.outsideDir));

			await h.session.prompt("/scratch pin exp-alpha");
			expect(h.notes.at(-1)).toContain('Pinned scratch "exp-alpha"');
			expect((await readRegistry(sb.projectCwd)).find((e) => e.name === "exp-alpha")?.pinned).toBe(true);
			await h.session.prompt("/scratch unpin exp-alpha");
			expect(h.notes.at(-1)).toContain('Unpinned scratch "exp-alpha"');
			expect((await readRegistry(sb.projectCwd)).find((e) => e.name === "exp-alpha")?.pinned).toBe(false);

			await h.session.prompt("/scratch gc --dry-run");
			expect(h.notes.at(-1)).toContain("[Dry run] Scratch GC complete");
			expect([fs.existsSync(sb.ws("exp-alpha")), fs.existsSync(wtPath)]).toEqual([true, true]);

			gcChoices.push("Pin permanently", "Remove anyway");
			await h.session.prompt("/scratch gc");
			expectContains(h.notes.at(-1), ["exp-alpha", "exp-wt", "exp-dirty-remove", "Newly pinned (1): exp-dirty-pin"]);
			expect([fs.existsSync(sb.ws("exp-alpha")), fs.existsSync(wtPath), fs.existsSync(dirtyRm.path), fs.existsSync(dirtyPin.path)]).toEqual(
				[false, false, false, true],
			);
			expect(git(sb.projectCwd, ["worktree", "list"])).not.toContain("exp-wt");

			const { entry: otherSafe } = await touchScratch(path.join(sb.sandboxRoot, "other-project"), { name: "other-safe" }, sb.agentDir);
			const delProj = path.join(sb.sandboxRoot, "deleted-project");
			await touchScratch(delProj, { name: "gone-ws" }, sb.agentDir);
			await rm(delProj, { recursive: true, force: true });
			await h.session.prompt("/scratch gc --all --yes");
			expectContains(h.notes.at(-1), ["other-safe", "Pruned missing projects (1)"]);
			expect(fs.existsSync(otherSafe.path)).toBe(false);

			const autoFile = sb.ws("auto-tracked", "hello.txt");
			await h.runTurns([w(autoFile, "auto tracked!")]);
			expect(fs.existsSync(autoFile)).toBe(true);
			expect((await readRegistry(sb.projectCwd)).some((e) => e.name === "auto-tracked")).toBe(true);
		});
	});

	it("deduplicates binding to the same pi instance via WeakSet", () => {
		let [tools, cmds] = [0, 0];
		const fakePi = { on: () => () => {}, registerTool: () => ++tools, registerCommand: () => ++cmds } as unknown as ExtensionAPI;
		const scratchExt = createScratchModule(sb.host);
		scratchExt(fakePi);
		scratchExt(fakePi);
		expect([tools, cmds]).toEqual([1, 1]);
	});

	it("AC-5 is registered in manifest before pika, wired into npm test, and documented", async () => {
		const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
		const [{ AGENT_RUNTIME_MODULES }, pkgRaw, readme] = await Promise.all([
			import("../../manifest.ts"),
			readFile(path.join(repoRoot, "packages/agent-modules/package.json"), "utf8"),
			readFile(path.join(repoRoot, "packages/agent-modules/scratch/README.md"), "utf8"),
		]);
		const pkg = JSON.parse(pkgRaw) as { scripts: Record<string, string> };
		expect(pkg.scripts["test:scratch"]).toBe("vitest run scratch");
		const vitestParts =
			pkg.scripts.test
				.split(" && ")
				.find((s) => s.startsWith("vitest run "))
				?.split(/\s+/) ?? [];
		expect(vitestParts).toEqual(expect.arrayContaining(["molt", "language", "scratch"]));
		expect(AGENT_RUNTIME_MODULES).toContain("./scratch/index.ts");
		expect(AGENT_RUNTIME_MODULES.at(-1)).toBe("./pika/index.ts");
		expect(AGENT_RUNTIME_MODULES.indexOf("./scratch/index.ts")).toBe(AGENT_RUNTIME_MODULES.indexOf("./processes/index.ts") - 1);
		expect(AGENT_RUNTIME_MODULES.indexOf("./processes/index.ts")).toBe(AGENT_RUNTIME_MODULES.indexOf("./pika/index.ts") - 1);
		expectContains(readme, [
			".pi/scratch/<name>",
			".pi/scratch/.gitignore",
			"/tmp",
			"scratch",
			...["Allow once", "Allow for this session", "Allow for this project", "Deny"],
			...["PINNED", "ACTIVE", "SAFE", "REVIEW"],
			...["list", "gc", "allow", "deny", "pin", "unpin"].map((c) => `/scratch ${c}`),
		]);
	});
});

describe("AC-10: wrapper option flags, process_start, and agent_browser external-path guards", () => {
	const asArgv = (list: string[][]) => list.map((argv) => ({ argv }));
	const checkBlocked = (tc: ToolCallHandler, tool: string, cases: readonly [unknown, string][], opts?: { checkAllowOnce?: boolean }) =>
		assertBlockedAndPrompted(tc, tool, sb.projectCwd, cases, opts);
	const checkAllowed = (tc: ToolCallHandler, tool: string, inputs: readonly unknown[]) =>
		assertAllowedUnprompted(tc, tool, sb.projectCwd, inputs);

	async function assertToolQuota(
		tc: ToolCallHandler,
		toolName: string,
		makeArgv: (i: number) => string[],
		overArgv: string[],
		firstName: string,
		overName: string,
	) {
		const ctx = makeHandlerCtx(sb.projectCwd, { hasUI: false, sessionId: "ac10-session" });
		for (let i = 0; i < SCRATCH_LIMITS.maxHeldPerSession; i++)
			expect(await tc({ toolName, input: { argv: makeArgv(i) } }, ctx)).toBeUndefined();
		expect((await readRegistry(sb.projectCwd)).some((e) => e.name === firstName)).toBe(true);
		const over = await tc({ toolName, input: { argv: overArgv } }, ctx);
		expect(over).toMatchObject({ block: true });
		expect(over?.reason).toContain(overName);
	}

	it("skips wrapper option flags for env, sudo, command, nohup, nice, and timeout and tracks env -C / sudo -D", () => {
		const out = resolveCanonicalPath(sb.outsideDir);
		const o = (n: string) => path.join(out, n);
		const d = sb.outsideDir;
		expectBashAll(
			[
				`env -u FOO cp a ${d}/b`,
				`env -i -0 -u FOO cp a ${d}/b`,
				`env -- cp a ${d}/b`,
				`env -S "VAR=1" cp a ${d}/b`,
				`sudo -u root cp a ${d}/b`,
				`sudo -H -n -u root -C 3 cp a ${d}/b`,
				`sudo --chdir=${d} cp /tmp/a b`,
				`command -p mv a ${d}/b`,
				`command -- cp a ${d}/b`,
				`nohup cp a ${d}/b`,
				`nice -n 10 cp a ${d}/b`,
				`timeout -s TERM 5 cp a ${d}/b`,
			],
			[o("b")],
		);
		expectBashAll(
			[`env -S "-C ${d}" touch x`, `env -C ${d} touch x && touch local.txt`, `env --chdir=${d} touch x`, `sudo -D ${d} touch x`],
			[o("x")],
		);
		expectBashExt([
			[`env --unset=FOO VAR=1 tee ${d}/f`, [o("f")]],
			[`sudo -u root tee ${d}/file`, [o("file")]],
			[`sudo -g wheel -E rm ${d}/f`, [o("f")]],
			[`command -v rm ${d}/f`, []],
		]);
	});

	it("guards bash wrapper commands with option flags in tool_call", async () => {
		const out = resolveCanonicalPath(sb.outsideDir);
		const d = sb.outsideDir;
		await checkBlocked(loadToolCallHandler(), "bash", [
			[{ command: `env -u FOO cp a ${d}/b` }, path.join(out, "b")],
			[{ command: `sudo -u root tee ${d}/file` }, path.join(out, "file")],
			[{ command: `command -p mv a ${d}/b` }, path.join(out, "b")],
			[{ command: `env -C ${d} touch created.txt` }, path.join(out, "created.txt")],
			[{ command: `sudo -D ${d} touch created2.txt` }, path.join(out, "created2.txt")],
		]);
	});

	it("guards process_start external write targets and external cwd while allowing in-project and /tmp writes", async () => {
		const tc = loadToolCallHandler();
		const out = resolveCanonicalPath(sb.outsideDir);
		await checkBlocked(tc, "process_start", [
			[{ command: `echo hi > ${sb.outsideDir}/a` }, path.join(out, "a")],
			[{ command: `env -u FOO tee ${sb.outsideDir}/b` }, path.join(out, "b")],
			[{ command: "echo hi > rel.txt", cwd: sb.outsideDir }, out],
			[{ command: "node server.js", cwd: sb.outsideDir }, out],
		]);

		const [p1, p2] = [[] as string[], [] as string[]];
		const targetFile = path.join(sb.outsideDir, "approved.log");
		const ctx1 = makeHandlerCtx(sb.projectCwd, { hasUI: true, prompts: p1, choice: "Allow for this session", sessionId: "ac10-session" });
		const ctx2 = makeHandlerCtx(sb.projectCwd, { hasUI: true, prompts: p2, choice: "Deny", sessionId: "ac10-session" });
		expect(await tc({ toolName: "process_start", input: { command: `echo hi > ${targetFile}` } }, ctx1)).toBeUndefined();
		expect(await tc({ toolName: "process_start", input: { command: `echo hi >> ${targetFile}` } }, ctx2)).toBeUndefined();
		expect(p1).toEqual([`Allow write outside project (${resolveCanonicalPath(targetFile)})?`]);
		expect(p2).toEqual([]);

		await checkAllowed(tc, "process_start", [
			{ command: "echo hi > local-output.txt" },
			{ command: "echo hi > /tmp/process-start-ok.txt" },
			{ command: "echo hi > ok.txt", cwd: "/tmp" },
			{ command: "echo hi > sub.txt", cwd: "." },
		]);
	});

	it("extracts and guards agent_browser external cwd and file-writing targets while allowing safe calls", async () => {
		const [out, proj] = [resolveCanonicalPath(sb.outsideDir), resolveCanonicalPath(sb.projectCwd)];
		const [d, o] = [sb.outsideDir, (n: string) => path.join(out, n)];
		const sharedExternal: [string[], string][] = [
			[["screenshot", `${d}/shot.png`], o("shot.png")],
			[["--session", "s1", "pdf", `${d}/out.pdf`], o("out.pdf")],
			[["state", "save", `${d}/state.json`], o("state.json")],
			[["trace", "start", `${d}/trace.zip`], o("trace.zip")],
			[["trace", "stop", `${d}/trace.zip`], o("trace.zip")],
			[["download", "@e1", `${d}/dl.bin`], o("dl.bin")],
			[["screenshot", "--selector", "#main", `${d}/sel.png`], o("sel.png")],
		];
		const safeReadOnly: string[][] = [
			["screenshot"],
			["screenshot", "--base64"],
			["open", "https://example.com"],
			["state", "load", `${d}/state.json`],
		];

		expectTargets(extractAgentBrowserWriteTargets, [
			...sharedExternal.map(([a, p]) => [a, [p]] as const),
			[
				["--session", "s1", "--headed", "--json", "--profile", "p1", "pdf", `${d}/out.pdf`],
				[path.join(proj, "p1"), o("out.pdf")],
			],
			[["--session=s1", "state", "save", `${d}/state.json`], [o("state.json")]],
			[["trace", "start", "--screenshots", `${d}/trace.zip`], [o("trace.zip")]],
			[["download", `${d}/direct.csv`], [o("direct.csv")]],
			...safeReadOnly.map((a) => [a, []] as const),
		]);
		expect(agentBrowserExternalPaths(["open", "https://example.com"], sb.projectCwd, d)).toEqual([out]);

		const toolCall = loadToolCallHandler();
		await checkBlocked(toolCall, "agent_browser", [
			[{ argv: ["open", "https://example.com"], cwd: d }, out],
			...sharedExternal.map(([argv, expected]) => [{ argv }, expected] as [unknown, string]),
		]);
		await checkAllowed(toolCall, "agent_browser", [
			...asArgv([
				...safeReadOnly,
				["screenshot", "/tmp/shot.png"],
				["screenshot", "artifacts/shot.png"],
				["--session", "s1", "pdf", "artifacts/out.pdf"],
			]),
			{ argv: ["open", "https://example.com"], cwd: "/tmp" },
		]);
	});

	it("extracts and guards agent_browser record restart identically to record start", async () => {
		const [proj, out] = [resolveCanonicalPath(sb.projectCwd), resolveCanonicalPath(sb.outsideDir)];
		const [d, o] = [sb.outsideDir, (n: string) => path.join(out, n)];
		const extCases: [string[], string][] = [
			[["record", "start", `${d}/start.webm`], o("start.webm")],
			[["record", "restart", `${d}/restart.webm`], o("restart.webm")],
			[["--session", "s1", "record", "restart", "--headed", `${d}/flagged.webm`], o("flagged.webm")],
			[["record", "--session", "s1", "restart", "--", `${d}/after-dd.webm`], o("after-dd.webm")],
		];
		expectTargets(extractAgentBrowserWriteTargets, [
			...extCases.map(([a, p]) => [a, [p]] as const),
			[["record", "--session=s1", "restart", "--json", `${d}/mid-flags.webm`], [o("mid-flags.webm")]],
			[["record", "restart", "artifacts/local.webm"], [path.join(proj, "artifacts/local.webm")]],
			[["record", "restart"], []],
			[["record", "stop"], []],
		]);
		const tc = loadToolCallHandler();
		await checkBlocked(
			tc,
			"agent_browser",
			extCases.map(([argv, p]) => [{ argv }, p]),
			{ checkAllowOnce: true },
		);
		await checkAllowed(
			tc,
			"agent_browser",
			asArgv([
				["record", "restart", "artifacts/local.webm"],
				["--session", "s1", "record", "restart", "--headed", "artifacts/local.webm"],
				["record", "restart", "/tmp/demo.webm"],
				["record", "stop"],
			]),
		);
	});

	it("extracts and guards agent_browser --profile and --download-path flags (separate and = forms)", async () => {
		const [proj, out] = [resolveCanonicalPath(sb.projectCwd), resolveCanonicalPath(sb.outsideDir)];
		const [d, url] = [sb.outsideDir, "https://example.com"];
		const flagArgvs: [string[], string][] = (
			[
				["--profile", "prof"],
				["--download-path", "dl"],
			] as const
		).flatMap(([flag, name]) => {
			const [raw, canon] = [`${d}/${name}`, path.join(out, name)];
			return [
				[[flag, raw, "open", url], canon],
				[[`${flag}=${raw}`, "open", url], canon],
				[["open", url, flag, raw], canon],
				[["open", url, `${flag}=${raw}`], canon],
			] as [string[], string][];
		});
		expectTargets(extractAgentBrowserWriteTargets, [
			...flagArgvs.map(([a, p]) => [a, [p]] as const),
			[
				["--profile", "my-profile", "--download-path=my-dl", "open", url],
				[path.join(proj, "my-profile"), path.join(proj, "my-dl")],
			],
			[["--session", "--profile", "open", url], []],
			[["open", "--", "--download-path", `${d}/dl`], []],
			[["--profile=", "--download-path=", "open", url], []],
		]);
		expect(agentBrowserExternalPaths(["--profile", "my-profile", "open", url], sb.projectCwd, d)).toEqual([
			out,
			path.join(out, "my-profile"),
		]);

		const tc = loadToolCallHandler();
		await checkBlocked(
			tc,
			"agent_browser",
			flagArgvs.map(([argv, p]) => [{ argv }, p]),
		);
		const safeFlags = [
			["--profile", "profiles/p1"],
			["--profile=profiles/p2"],
			["--download-path", "artifacts/dl"],
			["--download-path=artifacts/dl2"],
			["--profile", "/tmp/ab-profile"],
			["--download-path=/tmp/ab-dl"],
		];
		await checkAllowed(
			tc,
			"agent_browser",
			safeFlags.map((f) => ({ argv: [...f, "open", url] })),
		);
		await assertToolQuota(
			tc,
			"agent_browser",
			(i) => ["--profile", `.pi/scratch/browser-prof-${i}/data`, "open", url],
			["--download-path=.pi/scratch/browser-over/dl", "open", url],
			"browser-prof-0",
			"browser-over",
		);
	});

	it("extracts and guards agent_desktop file-writing options while leaving read-only calls unaffected", async () => {
		const [proj, out] = [resolveCanonicalPath(sb.projectCwd), resolveCanonicalPath(sb.outsideDir)];
		await symlink(sb.outsideDir, path.join(sb.projectCwd, "escape-link"));
		const [d, o] = [sb.outsideDir, (n: string) => path.join(out, n)];
		const [shot, dbg, trc, view] = [o("shot.png"), o("dbg.html"), o("trace.jsonl"), o("viewer.html")];

		const absArgvs: [string[], string][] = [
			[["screenshot", `${d}/shot.png`], shot],
			[["--screenshot", `${d}/dbg.html`, "snapshot"], dbg],
			[[`--screenshot=${d}/dbg.html`, "click", "@s1:e1"], dbg],
			[["click", "@s1:e1", "--screenshot", `${d}/after.html`], o("after.html")],
			[["--trace", `${d}/trace.jsonl`, "click", "@s1:e1"], trc],
			[[`--trace=${d}/trace.jsonl`, "snapshot"], trc],
			[["click", "@s1:e1", "--trace", `${d}/trace.jsonl`], trc],
			[["click", "@s1:e1", `--trace=${d}/trace.jsonl`], trc],
			[["trace", "export", "--out", `${d}/viewer.html`], view],
		];
		expectTargets(extractAgentDesktopWriteTargets, [
			...absArgvs.map(([a, p]) => [a, [p]] as const),
			[["screenshot", "--app", "Finder", "shots/finder.png"], [path.join(proj, "shots", "finder.png")]],
			[["screenshot", "shots/win.png", "--window-id", "42"], [path.join(proj, "shots", "win.png")]],
		]);
		const relExternal: [string[], string, string][] = [
			[["trace", "export"], d, out],
			[["screenshot", "shot.png"], d, shot],
			[["screenshot", "shot.png"], `@${d}`, shot],
			[["screenshot", "shot.png"], "escape-link", shot],
			[["click", "@s1:e1", "--screenshot", "dbg.html"], d, dbg],
			[["snapshot", "--trace=trace.jsonl"], d, trc],
			[["--trace", "t.jsonl", "click", "@s1:e1"], d, o("t.jsonl")],
			[["--screenshot=dbg.html", "snapshot"], d, dbg],
		];
		for (const [argv, cwd, expected] of relExternal)
			expect(agentDesktopExternalPaths(argv, sb.projectCwd, cwd), JSON.stringify(argv)).toEqual([expected]);

		const readOnlyArgvs: string[][] = [
			["snapshot", "-i", "--app", "Notes"],
			["list-windows"],
			["get", "text", "@s1:e1"],
			["status"],
			["click", "@s1:e1"],
			["screenshot"],
			["screenshot", "--app", "Notes", "--window-id", "42"],
			["trace", "show"],
			["trace", "export", "--help"],
			["--wait-for", "--trace", "click", "@s1:e1"],
			["type", "@s1:e1", "--", "--trace", `${d}/not-a-flag.jsonl`],
		];
		for (const argv of readOnlyArgvs) {
			expect(extractAgentDesktopWriteTargets(argv, sb.projectCwd), JSON.stringify(argv)).toEqual([]);
			expect(agentDesktopExternalPaths(argv, sb.projectCwd, d), JSON.stringify(argv)).toEqual([]);
		}

		const tc = loadToolCallHandler();
		await checkBlocked(tc, "agent_desktop", [
			...absArgvs.map(([argv, p]) => [{ argv }, p] as [unknown, string]),
			[{ argv: ["screenshot", "escape-link/shot.png"] }, shot],
			...relExternal.map(([argv, cwd, p]) => [{ argv, cwd }, p] as [unknown, string]),
		]);
		const safeDesktop = [
			["screenshot", "artifacts/shot.png"],
			["screenshot", "/tmp/desktop-shot.png"],
			["--screenshot", "artifacts/dbg.html", "snapshot"],
			["--screenshot=/tmp/dbg.html", "click", "@s1:e1"],
			["--trace", "artifacts/trace.jsonl", "click", "@s1:e1"],
			["--trace=/tmp/trace.jsonl", "snapshot"],
			["snapshot", "-i", "--app", "Notes"],
		];
		await checkAllowed(tc, "agent_desktop", [
			...asArgv(safeDesktop),
			{ argv: ["screenshot", "shot.png"], cwd: "/tmp" },
			{ argv: ["screenshot", "/tmp/desktop-shot.png"], cwd: d },
			{ argv: ["screenshot", "artifacts/shot.png"], cwd: "none" },
			...readOnlyArgvs.slice(0, 8).map((argv) => ({ argv, cwd: d })),
		]);
		await assertToolQuota(
			tc,
			"agent_desktop",
			(i) => ["--trace", `.pi/scratch/desktop-ws-${i}/trace.jsonl`, "snapshot"],
			["screenshot", ".pi/scratch/desktop-ws-over/shot.png"],
			"desktop-ws-0",
			"desktop-ws-over",
		);
	});

	it('prompts only once on "Allow once" when a relative ../ cwd matches a write target in process_start or agent_browser', async () => {
		const toolCall = loadToolCallHandler();
		const [out, tmp] = [resolveCanonicalPath(sb.outsideDir), resolveCanonicalPath(os.tmpdir())];
		for (const [toolName, input, expectedPath] of [
			["process_start", { command: "touch .", cwd: "../outside" }, out],
			["process_start", { command: "touch .", cwd: "../.." }, tmp],
			["agent_browser", { argv: ["--profile", ".", "open", "https://example.com"], cwd: "../outside" }, out],
			["agent_browser", { argv: ["--profile", ".", "open", "https://example.com"], cwd: "../.." }, tmp],
		] as const) {
			const prompts: string[] = [];
			const ctx = makeHandlerCtx(sb.projectCwd, { hasUI: true, prompts, choice: "Allow once", sessionId: "ac10-session" });
			expect(await toolCall({ toolName, input }, ctx), `${toolName} ${JSON.stringify(input)}`).toBeUndefined();
			expect(prompts, `${toolName} ${JSON.stringify(input)}`).toEqual([`Allow write outside project (${expectedPath})?`]);
		}
	});
});
