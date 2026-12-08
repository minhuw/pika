import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { TRAILER_FINGERPRINT, TRAILER_STEP } from "../../src/config.ts";
import type { Vcs } from "../../src/types.ts";
import { checkGitVersion, GitError, hasHerderTrailer, openVcs, projectNameFromConfig, RefConflictError, repositoryName, requireGit, savedProjectName } from "../../src/vcs/git.ts";
import { isolateGitConfig } from "../support/env.ts";
import { checkout, type GitFixture, withGitFixture } from "../support/git-fixture.ts";
import { createTempDir, listWorktrees } from "../support/helpers.ts";

const spec = <T>(name: string) => (JSON.parse(readFileSync(new URL(`../../../../../docs/specs/${name}`, import.meta.url), "utf8")) as { cases: T[] }).cases;
isolateGitConfig();

const SHA40 = /^[0-9a-f]{40}$/, RUN = "20260101-000000-abcd";
const herderRoot = (fx: GitFixture) => join(fx.commonDir, "herder", "worktrees");
const slot = (fx: GitFixture, name = "s1", runId = RUN) => join(herderRoot(fx), runId, name);
const wtList = (fx: GitFixture) => fx.git("worktree", "list", "--porcelain");
const put = (root: string, files: Record<string, string | Buffer | null>) => {
	for (const [f, c] of Object.entries(files)) { const p = join(root, f); if (c === null) rmSync(p); else { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, c); } }
};
const untouched = (fn: (fx: GitFixture, vcs: Vcs) => void, files?: Record<string, string>, setup?: (fx: GitFixture) => void) =>
	withGitFixture((fx) => { setup?.(fx); const vcs = openVcs(fx.dir), before = checkout(fx); fn(fx, vcs); expect({ ...checkout(fx), branches: before.branches }).toEqual(before); expect(fx.status()).toBe(""); }, files);
const withLinked = (fn: (fx: GitFixture, linked: string) => void, files?: Record<string, string>) =>
	withGitFixture((fx) => {
		const parent = realpathSync(mkdtempSync(join(tmpdir(), "herder-linked-")));
		try { const linked = join(parent, "wt"); fx.git("worktree", "add", "-q", "-b", "side", linked); fn(fx, linked); } finally { rmSync(parent, { recursive: true, force: true }); }
	}, files);
const withWt = <T>(fx: GitFixture, vcs: Vcs, base: string, fn: (p: string) => T, name = "s1") => {
	const p = slot(fx, name); vcs.addWorktree(p, base); try { return fn(p); } finally { vcs.removeWorktree(p); }
};
const snap = (fx: GitFixture, vcs: Vcs, base: string, files: Record<string, string | Buffer | null>, msg = "tip\n", name = "s1") =>
	withWt(fx, vcs, base, (p) => { put(p, files); return vcs.snapshot(p, msg)!; }, name);
const installHooks = (fx: GitFixture, dirName: string, names: string[]) => {
	const dir = join(fx.commonDir, dirName); mkdirSync(dir);
	for (const h of names) writeFileSync(join(dir, h), `#!/bin/sh\ntouch "${dir}/ran-${h}"\nexit 1\n`, { mode: 0o755 });
	fx.git("config", "core.hooksPath", dir); return dir;
};

describe("vcs/git", () => {
	it("checks git version, binds repos/subdirs/detached HEAD/linked worktrees, and reads project names", async () => {
		for (const [raw, ver] of [["git version 2.38.0", "2.38.0"], ["git version 2.39.3 (Apple Git-146)", "2.39.3"], ["git version 3.0", "3.0.0"], ["git version 2.41.0.windows.1", "2.41.0"]] as const) expect(checkGitVersion(raw)).toBe(ver);
		expect(() => checkGitVersion("git version 2.37.9")).toThrow(/Herder requires git >= 2\.38\.0.*found 2\.37\.9/);
		expect(() => checkGitVersion("garbage")).toThrow(/Herder requires git >= 2\.38\.0/);
		expect(requireGit()).toMatch(/^\d+\.\d+\.\d+$/);
		await untouched((fx) => { const vcs = openVcs(join(fx.dir, "src")); expect([vcs.topLevel(), vcs.commonDir(), vcs.head(), vcs.currentBranch()]).toEqual([fx.dir, realpathSync(fx.commonDir), fx.head(), "main"]); }, { "src/a.txt": "a\n" });
		await withGitFixture((fx) => { fx.git("checkout", "-q", "--detach"); expect(openVcs(fx.dir).currentBranch()).toBeNull(); });
		const { dir, cleanup } = createTempDir("herder-norepo-");
		try { process.env.GIT_CEILING_DIRECTORIES = tmpdir(); expect(() => openVcs(dir)).toThrow(/Herder needs a git working tree/); }
		finally { delete process.env.GIT_CEILING_DIRECTORIES; cleanup(); }
		await withLinked((fx, linked) => {
			const vcs = openVcs(linked), common = vcs.commonDir(), name = fx.dir.split("/").at(-1);
			expect([vcs.topLevel(), common, vcs.currentBranch(), repositoryName(openVcs(fx.dir).commonDir()), repositoryName(common)]).toEqual([linked, fx.commonDir, "side", name, name]);
			for (const { commonDir, expected, case: label } of spec<{ commonDir: string; expected: string | null; case: string }>("project-names.json")) expect(repositoryName(commonDir), `${JSON.stringify(commonDir)} (${label})`).toBe(expected ?? undefined);
			for (const { text, project, case: label } of spec<{ text: string; project: string | null; case: string }>("project-config.json")) expect(projectNameFromConfig(text), label).toBe(project ?? undefined);
			expect(savedProjectName(common)).toBeUndefined();
			put(fx.dir, { ".pi/pika/project.json": JSON.stringify({ remote: null, project: "named" }) });
			expect([savedProjectName(common), savedProjectName(openVcs(fx.dir).commonDir()), savedProjectName(join(fx.dir, "server.git"))]).toEqual(["named", "named", undefined]);
		});
	});

	it("checks cleanliness, checkoutTree, and worktreeHead without touching index or checkout", async () => {
		await withGitFixture((fx) => {
			const vcs = openVcs(fx.dir);
			expect([vcs.isClean(), vcs.checkoutTree()]).toEqual([true, vcs.treeOf(fx.head())]);
			fx.write("ignored.log", "x\n"); expect(vcs.isClean()).toBe(true);
			fx.write("new.txt", "x\n"); expect(vcs.isClean()).toBe(false);
			rmSync(join(fx.dir, "new.txt"));
			put(fx.dir, { "README.md": "changed\n", "src/new.txt": "new\n", "debug.log": "ignored\n" });
			expect(vcs.isClean()).toBe(false);
			const before = checkout(fx), tree = vcs.checkoutTree();
			expect([checkout(fx).index, fx.status()]).toEqual([before.index, before.status]);
			fx.git("add", "-A"); expect(tree).toBe(fx.git("write-tree"));
		}, { "README.md": "# r\n", ".gitignore": "*.log\n" });
		await untouched((fx, vcs) => withWt(fx, vcs, fx.head(), (p) => {
			expect([vcs.isClean(p), vcs.worktreeHead(p)]).toEqual([true, fx.head()]);
			put(p, { "curated.txt": "x\n" });
			expect(vcs.isClean(p)).toBe(false);
			expect(vcs.snapshot(p, "curated\n")).toBe(vcs.worktreeHead(p));
			expect(() => vcs.worktreeHead(fx.dir)).toThrow(/refusing/);
		}));
	});

	it("manages detached worktrees, broken/locked/run-dir removals, and preserves user stale worktrees", async () => {
		await untouched((fx, vcs) => {
			const first = fx.git("rev-parse", "HEAD~1"), p = slot(fx);
			expect(() => vcs.addWorktree(join(fx.dir, "wt"), fx.head())).toThrow(/only operates on worktrees inside/);
			expect(existsSync(join(fx.dir, "wt"))).toBe(false);
			for (const bad of [fx.dir, fx.commonDir, join(fx.dir, "..")]) expect(() => vcs.removeWorktree(bad)).toThrow(/refusing/);
			vcs.addWorktree(p, first);
			expect([existsSync(join(p, "README.md")), existsSync(join(p, "b.txt")), openVcs(p).head(), openVcs(p).currentBranch(), openVcs(p).commonDir(), wtList(fx).includes(p)]).toEqual([true, false, first, null, vcs.commonDir(), true]);
			put(p, { "dirty.txt": "x\n" }); vcs.removeWorktree(p);
			expect([existsSync(p), wtList(fx).includes(p), listWorktrees(fx).length]).toEqual([false, false, 1]);
			vcs.removeWorktree(p); vcs.removeWorktree(slot(fx, "never-created"));

			const [half, deleted, locked, lockedGone] = ["half", "deleted", "locked", "locked-gone"].map((n) => slot(fx, n)) as [string, string, string, string];
			put(half, { "partial.txt": "x\n" }); vcs.removeWorktree(half); expect(existsSync(half)).toBe(false);
			for (const [w, lock, del] of [[deleted, false, true], [locked, true, false], [lockedGone, true, true]] as const) {
				vcs.addWorktree(w, fx.head()); if (lock) fx.git("worktree", "lock", w); if (del) rmSync(w, { recursive: true, force: true });
				vcs.removeWorktree(w); expect([existsSync(w), wtList(fx).includes(w)]).toEqual([false, false]);
			}
			expect(listWorktrees(fx)).toHaveLength(1);
			vcs.addWorktree(locked, fx.head()); vcs.removeWorktree(locked);
			const run = join(herderRoot(fx), RUN), other = slot(fx, "s1", "20260101-000000-ffff");
			const [live, gone, lk, hf] = ["live", "gone", "locked", "half"].map((n) => slot(fx, n)) as [string, string, string, string];
			for (const w of [live, gone, lk, other]) vcs.addWorktree(w, fx.head());
			put(live, { "dirty.txt": "x\n" }); rmSync(gone, { recursive: true, force: true }); fx.git("worktree", "lock", lk); mkdirSync(hf, { recursive: true });
			vcs.removeWorktree(run); expect([existsSync(run), listWorktrees(fx).length, wtList(fx).includes(other)]).toEqual([false, 2, true]);
			vcs.removeWorktree(run); expect(() => vcs.removeWorktree(herderRoot(fx))).toThrow(/only operates on worktrees inside/);
			expect(existsSync(other)).toBe(true); vcs.removeWorktree(other);
		}, undefined, (fx) => fx.commit("second", { "b.txt": "b\n" }));
		await withLinked((fx, linked) => {
			rmSync(linked, { recursive: true, force: true });
			const vcs = openVcs(fx.dir), live = slot(fx, "live"), gone = slot(fx, "gone");
			vcs.addWorktree(live, fx.head()); vcs.addWorktree(gone, fx.head()); rmSync(gone, { recursive: true, force: true });
			for (const p of [live, gone, join(herderRoot(fx), RUN)]) vcs.removeWorktree(p);
			expect([wtList(fx).includes(`worktree ${linked}`), wtList(fx).includes(live), wtList(fx).includes(gone)]).toEqual([true, false, false]);
		});
	});

	it("skips hooks, resets worktrees in-place, and enforces the worktree allowlist", async () => {
		await withGitFixture((fx) => {
			const hooks = installHooks(fx, "test-hooks", ["post-checkout", "pre-commit", "commit-msg", "post-commit", "reference-transaction"]);
			expect(snap(fx, openVcs(fx.dir), fx.head(), { "x.txt": "x\n" }, "herder step a-0\n")).toMatch(SHA40);
			expect([existsSync(join(hooks, "ran-post-checkout")), existsSync(join(hooks, "ran-pre-commit"))]).toEqual([false, false]);
		});
		await withGitFixture((fx) => {
			const first = fx.head(); rmSync(join(fx.dir, "old.txt"));
			const second = fx.commit("second", { "new.txt": "new\n" }), vcs = openVcs(fx.dir);
			withWt(fx, vcs, first, (p) => {
				const keepIno = statSync(join(p, "keep.txt")).ino;
				fx.git("-C", p, "checkout", "-q", "-b", "agent-branch");
				put(p, { "README.md": "dirty\n", "new.txt/blocker.txt": "untracked dir\n", "staged.txt": "staged\n", "build.log": "ignored\n" });
				fx.git("-C", p, "add", "staged.txt");
				const hooks = installHooks(fx, "reset-hooks", ["post-checkout"]);
				vcs.resetWorktree(p, second);
				expect([vcs.worktreeHead(p), openVcs(p).currentBranch(), vcs.isClean(p), readFileSync(join(p, "README.md"), "utf8"), readFileSync(join(p, "new.txt"), "utf8"), statSync(join(p, "keep.txt")).ino, existsSync(join(hooks, "ran-post-checkout")), ...["old.txt", "staged.txt", "build.log"].map((f) => existsSync(join(p, f)))])
					.toEqual([second, null, true, "# r\n", "new\n", keepIno, false, false, false, false]);
			}, "rw-0");
			fx.git("branch", "-q", "-D", "agent-branch");
		}, { "README.md": "# r\n", "keep.txt": "keep\n", "old.txt": "old\n", ".gitignore": "*.log\n" });
		await withLinked((fx, linked) => {
			put(linked, { "untracked.txt": "x\n" }); fx.write("src/new.txt", "x\n");
			const vcs = openVcs(fx.dir), root = herderRoot(fx), before = { head: fx.head(), index: readFileSync(join(fx.commonDir, "index")), linkedHead: fx.git("-C", linked, "rev-parse", "HEAD") };
			mkdirSync(join(root, "run"), { recursive: true }); symlinkSync(join(fx.dir, "src"), join(root, "run", "link"));
			const outside = [join(fx.dir, "src"), linked, "", `${root}/run/../../../..`, `${root}/run/../..`, join(root, "run", "link"), join(root, "run", "link", "deeper"), root, `${root}/`, fx.dir, fx.commonDir, join(fx.commonDir, "herder")];
			vi.spyOn(process, "cwd").mockReturnValue(join(fx.dir, "src"));
			try { for (const p of outside) for (const fn of [() => vcs.removeWorktree(p), () => vcs.resetWorktree!(p, before.head), () => vcs.snapshot(p, "x\n"), () => vcs.snapshot(p, "x\n", before.head), () => vcs.isClean(p), () => vcs.addWorktree(p, before.head)]) expect(fn, JSON.stringify(p)).toThrow(/only operates on worktrees inside/); }
			finally { vi.restoreAllMocks(); }
			expect([fx.read("src/a.txt"), fx.read("src/new.txt"), fx.head(), readFileSync(join(fx.commonDir, "index")).equals(before.index), readFileSync(join(linked, "untracked.txt"), "utf8"), fx.git("-C", linked, "symbolic-ref", "HEAD"), fx.git("-C", linked, "rev-parse", "HEAD"), fx.git("-C", linked, "status", "--porcelain"), wtList(fx).includes(`worktree ${linked}`)])
				.toEqual(["a\n", "x\n", before.head, true, "x\n", "refs/heads/side", before.linkedHead, "?? untracked.txt", true]);
		}, { "README.md": "# r\n", "src/a.txt": "a\n" });
		await untouched((fx, vcs) => {
			const p = slot(fx); vcs.addWorktree(p, fx.head());
			put(p, { "x.txt": "x\n", ".git": `gitdir: ${fx.commonDir}\n` });
			for (const fn of [() => vcs.snapshot(p, "x\n"), () => vcs.isClean(p), () => vcs.resetWorktree!(p, fx.head())]) expect(fn).toThrow(/not a Herder worktree/);
			vcs.removeWorktree(p); expect(existsSync(p)).toBe(false);
		});
	});

	it("does not run hooks defined in configuration, except when fast-forwarding", (context) =>
		withGitFixture((fx) => {
			const log = join(fx.commonDir, "spy.log");
			fx.git("config", "hook.spy.command", `echo ran >> '${log}'`);
			for (const ev of ["post-checkout", "reference-transaction", "post-index-change", "pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-merge", "post-rewrite"]) fx.git("config", "--add", "hook.spy.event", ev);
			fx.git("update-ref", "refs/spy-probe", "HEAD");
			if (!existsSync(log)) context.skip();
			fx.git("update-ref", "-d", "refs/spy-probe"); rmSync(log);
			const vcs = openVcs(fx.dir), base = fx.head();
			const second = withWt(fx, vcs, base, (p) => {
				expect(vcs.isClean(p)).toBe(true);
				put(p, { "x.txt": "x\n" }); const first = vcs.snapshot(p, "one\n")!;
				put(p, { "y.txt": "y\n" }); const sec = vcs.snapshot(p, "two\n", base)!;
				vcs.updateRef("refs/herder/run/integration", first, null); vcs.updateRef("refs/herder/run/integration", sec, first);
				vcs.mergeTree(first, sec, base); vcs.commitTree(vcs.treeOf(sec), [base], "c\n"); vcs.deleteRefs("refs/herder/run");
				return sec;
			});
			vcs.applyDiff(base, second);
			expect(existsSync(log)).toBe(false);
			for (const f of ["x.txt", "y.txt"]) rmSync(join(fx.dir, f));
			vcs.fastForward(second); expect(existsSync(log)).toBe(true);
		}));

	it("commits changes, squashes agent commits onto base, refuses invalid dirs, and falls back to Herder identity", async () => {
		await untouched((fx, vcs) => withWt(fx, vcs, fx.head(), (p) => {
			const base = fx.head();
			expect(vcs.snapshot(p, "nothing\n")).toBeNull();
			put(p, { "new.txt": "new\n", "build.log": "ignored\n", "old.txt": null, "deep/er/file.txt": "deep\n" });
			const msg = `herder step a-0\n\n${TRAILER_STEP}: a-0\n${TRAILER_FINGERPRINT}: f00d\n`, commit = vcs.snapshot(p, msg)!;
			expect(commit).toMatch(SHA40);
			expect([vcs.parentsOf(commit), vcs.message(commit), vcs.trailers(commit), fx.git("ls-tree", "-r", "--name-only", commit).split("\n"), openVcs(p).head(), vcs.isClean(p), vcs.snapshot(p, "again\n")])
				.toEqual([[base], msg, { [TRAILER_STEP.toLowerCase()]: "a-0", [TRAILER_FINGERPRINT.toLowerCase()]: "f00d" }, [".gitignore", "README.md", "deep/er/file.txt", "new.txt"], commit, true, null]);
			put(p, { "new.txt": "newer\n" });
			expect(vcs.parentsOf(vcs.snapshot(p, "second\n")!)).toEqual([commit]);
		}), { "README.md": "# r\n", "old.txt": "old\n", ".gitignore": "*.log\n" });
		await untouched((fx, vcs) => {
			expect(() => vcs.snapshot(fx.dir, "x")).toThrow(/only operates on worktrees inside/);
			const p = slot(fx); vcs.addWorktree(p, fx.head()); put(p, { "src/b.txt": "b\n" });
			expect(() => vcs.snapshot(join(p, "src"), "x")).toThrow(/not a Herder worktree/);
			mkdirSync(slot(fx, "plain")); expect(() => vcs.snapshot(slot(fx, "plain"), "x")).toThrow();
			expect(openVcs(p).head()).toBe(fx.head());
			vcs.removeWorktree(join(herderRoot(fx), RUN));
		}, { "src/a.txt": "a\n" });
		await untouched((fx, vcs) => {
			const base = fx.head();
			withWt(fx, vcs, base, (p) => {
				const agent = (...a: string[]) => fx.git("-C", p, ...a);
				put(p, { "a.txt": "a\n" }); agent("add", "a.txt"); agent("commit", "-q", "-m", "agent one");
				agent("checkout", "-q", "-b", "agent-branch");
				put(p, { "b.txt": "b\n" }); agent("add", "b.txt"); agent("commit", "-q", "-m", "agent two");
				const agentTip = agent("rev-parse", "HEAD");
				put(p, { "c.txt": "c\n", "README.md": "changed\n", "x.log": "ignored\n" });
				const commit = vcs.snapshot(p, "herder step a-0\n", base.slice(0, 12))!;
				expect(commit).toMatch(SHA40);
				expect([vcs.parentsOf(commit), vcs.message(commit), fx.git("show", `${commit}:README.md`), fx.git("ls-tree", "-r", "--name-only", commit).split("\n"), openVcs(p).head(), openVcs(p).currentBranch(), fx.git("rev-parse", "refs/heads/agent-branch"), vcs.snapshot(p, "same\n", commit)])
					.toEqual([[base], "herder step a-0\n", "changed", [".gitignore", "README.md", "a.txt", "b.txt", "c.txt"], commit, null, agentTip, null]);
			});
			fx.git("branch", "-q", "-D", "agent-branch");
		}, { "README.md": "# r\n", ".gitignore": "*.log\n" });
		await untouched((fx, vcs) => withWt(fx, vcs, fx.head(), (p) => {
			const base = fx.head();
			put(p, { "a.txt": "a\n" }); fx.git("-C", p, "add", "a.txt"); fx.git("-C", p, "commit", "-q", "-m", "agent");
			const agentCommit = fx.git("-C", p, "rev-parse", "HEAD"), commit = vcs.snapshot(p, "step\n", base)!;
			expect([vcs.parentsOf(commit), vcs.treeOf(commit)]).toEqual([[base], vcs.treeOf(agentCommit)]);
			rmSync(join(p, "a.txt")); fx.git("-C", p, "commit", "-q", "-am", "agent reverts");
			expect(vcs.snapshot(p, "step\n", base)).toBeNull();
		}));
		await withGitFixture((fx) => {
			fx.git("config", "--unset", "user.name"); fx.git("config", "--unset", "user.email");
			const saved = { ...process.env };
			for (const name of ["EMAIL", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[name];
			try { expect(fx.git("log", "-1", "--format=%an <%ae>|%cn <%ce>", snap(fx, openVcs(fx.dir), fx.head(), { "x.txt": "x\n" }, "internal\n"))).toBe("Herder <herder@localhost>|Herder <herder@localhost>"); }
			finally { process.env = saved; }
		});
	});

	it("handles ref CAS, bad OIDs/names, and prefix deletion safely", () =>
		untouched((fx, vcs) => {
			const a = fx.head(), b = vcs.commitTree(vcs.treeOf(a), [a], "b\n"), c = vcs.commitTree(vcs.treeOf(a), [b], "c\n"), ref = "refs/herder/run/integration";
			expect(vcs.readRef(ref)).toBeNull();
			vcs.updateRef(ref, a, null); expect(vcs.readRef(ref)).toBe(a);
			expect(() => vcs.updateRef(ref, b, null)).toThrow(RefConflictError);
			vcs.updateRef(ref, b, a);
			let err: unknown; try { vcs.updateRef(ref, c, a); } catch (e) { err = e; }
			expect(err).toBeInstanceOf(RefConflictError);
			expect(err).toMatchObject({ ref, expected: a, actual: b });
			expect(vcs.readRef(ref)).toBe(b);
			vcs.updateRef(ref, c); vcs.updateRef("refs/herder/run/missing", a);
			expect([vcs.readRef(ref), vcs.readRef("refs/herder/run/missing")]).toEqual([c, a]);
			expect(() => vcs.updateRef("refs/herder/run/never", b, a)).toThrow(RefConflictError);
			for (const bad of ["HEAD", "main", "refs/herder/run/x\ndelete refs/heads/main"]) expect(() => vcs.updateRef(bad, b)).toThrow(/only full names under refs/);
			for (const bad of [`${a}\ndelete refs/heads/main`, `${a} ${a}`, a.slice(0, 12), a.toUpperCase(), `${a}0`, "HEAD", "main", ""]) {
				expect(() => vcs.updateRef("refs/herder/run/x", bad), JSON.stringify(bad)).toThrow(/not a full object id/);
				expect(() => vcs.updateRef("refs/herder/run/x", a, bad), JSON.stringify(bad)).toThrow(/not a full object id/);
			}
			expect([vcs.readRef("refs/heads/main"), vcs.readRef("refs/herder/run/x")]).toEqual([a, null]);
			vcs.updateRef(`refs/heads/herder/${RUN}`, a, null); expect(vcs.readRef(`refs/heads/herder/${RUN}`)).toBe(a);
			vcs.deleteRefs("refs/herder/run");
			for (const r of ["refs/herder/run1/base", "refs/herder/run1/integration", "refs/herder/run1/steps/a-0", "refs/herder/run10/base", "refs/herder/run2/base"]) vcs.updateRef(r, a, null);
			vcs.deleteRefs("refs/herder/run1");
			expect(fx.git("for-each-ref", "--format=%(refname)", "refs/herder").split("\n")).toEqual(["refs/herder/run10/base", "refs/herder/run2/base"]);
			vcs.deleteRefs("refs/herder/run1/"); vcs.deleteRefs("refs/herder/run2/");
			expect([vcs.readRef("refs/herder/run2/base"), vcs.readRef("refs/herder/run10/base")]).toEqual([null, a]);
			for (const prefix of ["refs/herder/*", "herder", "refs/herder/", "refs/herder", "refs/herder//", "refs/heads", "refs/heads/", "refs/", "", "refs/herder//run10", "refs/herder/run 10", "refs/herder/./run10", "refs/herder/../heads", "refs/herder/run1?", "refs/herder/run1\\x"]) {
				expect(() => vcs.deleteRefs(prefix), JSON.stringify(prefix)).toThrow(/only refs\/herder\/<runId>/);
			}
			expect([vcs.readRef("refs/herder/run10/base"), vcs.readRef("refs/heads/main")]).toEqual([a, a]);
		}));

	it("resolves objects, reads trailers, skips GPG signing, and summarizes diffs", async () => {
		for (const [msg, expected] of [
			["fix: x\n\nHerder-Step: a-0\n", true], ["fix\n\nherder-fingerprint : f\nmore prose\n", true], ["fix\n\nHERDER-STEP:x", true], ["Herder-:x", true],
			["fix: mention Herder-Step: inline\n", false], ["feat(herder): add it\n\nHerder: the tool\nherder-step is a word\n", false],
		] as const) expect(hasHerderTrailer(msg)).toBe(expected);
		await untouched((fx, vcs) => {
			const a = fx.head(); fx.git("tag", "v1");
			expect([vcs.resolve("HEAD"), vcs.resolve("v1"), vcs.resolve(a.slice(0, 10)), vcs.treeOf(a), vcs.parentsOf(a)]).toEqual([a, a, a, fx.git("rev-parse", "HEAD^{tree}"), []]);
			expect(() => vcs.resolve("nope")).toThrow(/not a commit: nope/);
			for (const bad of [vcs.treeOf(a), "--all"]) expect(() => vcs.resolve(bad)).toThrow(/not a commit/);
			const b = vcs.commitTree(vcs.treeOf(a), [a], "b\n"), msg = "Subject line\n\nBody  with  spaces\n\n\n  indented\n\nSigned-off-by: Someone <s@example.test>\nHerder-Step: x-1\n";
			const merge = vcs.commitTree(vcs.treeOf(a), [a, b], msg);
			expect([vcs.parentsOf(merge), vcs.message(merge), vcs.trailers(merge), vcs.trailers(b), vcs.message(vcs.commitTree(vcs.treeOf(a), [], "no newline")), fx.git("log", "-1", "--format=%an <%ae>", merge)])
				.toEqual([[a, b], msg, { "signed-off-by": "Someone <s@example.test>", "herder-step": "x-1" }, {}, "no newline\n", "Herder Test <herder@example.test>"]);
			const tCommit = vcs.commitTree(vcs.treeOf(a), [a], "Subject\n\nHerder-Step: in-the-body\nprose that is not a trailer\n\nherder-STEP: x-1\nHERDER-Fingerprint: f00d\n");
			expect([vcs.trailers(tCommit), vcs.trailers(tCommit)[TRAILER_FINGERPRINT.toLowerCase()]]).toEqual([{ "herder-step": "x-1", "herder-fingerprint": "f00d" }, "f00d"]);
			fx.git("config", "trailer.separators", ":#");
			expect(vcs.trailers(vcs.commitTree(vcs.treeOf(a), [a], "Subject\n\nHerder-Step# x-1\n"))).toEqual({});

			const marker = join(fx.commonDir, "signed"), gpg = join(fx.commonDir, "fake-gpg");
			writeFileSync(gpg, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
			fx.git("config", "commit.gpgSign", "true"); fx.git("config", "gpg.program", gpg);
			const unsigned = vcs.commitTree(vcs.treeOf(a), [a], "x\n");
			const [first, second] = withWt(fx, vcs, a, (p) => {
				put(p, { "a.txt": "1\n2\n3\n" }); const f1 = vcs.snapshot(p, "one\n", a)!;
				put(p, { "a.txt": "1\nTWO\n3\n", "bin.dat": Buffer.from([0, 1, 2, 0, 255]) }); return [f1, vcs.snapshot(p, "two\n")!] as const;
			});
			expect([fx.git("cat-file", "commit", unsigned).includes("gpgsig"), fx.git("cat-file", "commit", first).includes("gpgsig"), existsSync(marker), vcs.revList(`${a}..${second}`), vcs.revList(`${second}..${second}`), vcs.changedLines(`${a}..${first}`), vcs.changedLines(`${first}..${second}`), vcs.changedLines(`${second}..${second}`)])
				.toEqual([false, false, false, [first, second], [], 3, 3, 0]);
			expect(vcs.diffStat(`${a}..${second}`)).toMatch(/a\.txt +\| +3 \+\+\+\n bin\.dat +\| Bin 0 -> 5 bytes\n 2 files changed, 3 insertions\(\+\)$/);
		});
	});

	it("merges/replays trees and delivers via fastForward and applyDiff", async () => {
		const files = { "f.txt": "a\nb\nc\nd\ne\n", "g.txt": "g\n", "h.txt": "h\n" };
		const sides = (fx: GitFixture, vcs: Vcs, ours: Record<string, string>, theirs: Record<string, string>) => {
			const base = fx.head();
			return { base, ours: snap(fx, vcs, base, ours, "ours\n", "ours"), theirs: snap(fx, vcs, base, theirs, "theirs\n", "theirs") };
		};
		await untouched((fx, vcs) => {
			const clean = sides(fx, vcs, { "f.txt": "A\nb\nc\nd\ne\n", "new.txt": "n\n" }, { "f.txt": "a\nb\nc\nd\nE\n" }), ok = vcs.mergeTree(clean.ours, clean.theirs);
			expect(ok).toMatchObject({ clean: true, conflicts: [] });
			expect([fx.git("show", `${ok.tree}:f.txt`), fx.git("show", `${ok.tree}:new.txt`)]).toEqual(["A\nb\nc\nd\nE", "n"]);
			const clash = sides(fx, vcs, { "f.txt": "X\nb\nc\nd\nX\n", "g.txt": "ours\n", "h.txt": "fine\n" }, { "f.txt": "Y\nb\nc\nd\nY\n", "g.txt": "theirs\n" }), bad = vcs.mergeTree(clash.ours, clash.theirs);
			expect(bad).toMatchObject({ clean: false, conflicts: ["f.txt", "g.txt"] });
			expect(bad.tree).toMatch(SHA40);
			expect(() => vcs.mergeTree(fx.head(), vcs.commitTree(vcs.treeOf(fx.head()), [], "orphan\n"))).toThrow(/merge-tree/);
			expect(() => vcs.mergeTree("nope", fx.head())).toThrow(/not a commit/);
			const rep = sides(fx, vcs, { "g.txt": "moved on\n" }, { "f.txt": "a\nb\nC\nd\ne\n" }), onTop = vcs.commitTree(vcs.treeOf(rep.theirs), [rep.theirs], "later\n");
			const replay = vcs.mergeTree(rep.ours, rep.theirs, rep.base), empty = vcs.mergeTree(rep.ours, onTop, rep.theirs);
			expect([replay.clean, fx.git("show", `${replay.tree}:g.txt`), fx.git("show", `${replay.tree}:f.txt`), empty.clean, fx.git("show", `${empty.tree}:f.txt`)]).toEqual([true, "moved on", "a\nb\nC\nd\ne", true, "a\nb\nc\nd\ne"]);
			const rClash = sides(fx, vcs, { "f.txt": "a\nb\nOURS\nd\ne\n" }, { "f.txt": "a\nb\nTHEIRS\nd\ne\n" });
			expect(vcs.mergeTree(rClash.ours, rClash.theirs, rClash.base)).toMatchObject({ clean: false, conflicts: ["f.txt"] });
		}, files);
		await withGitFixture((fx) => {
			const vcs = openVcs(fx.dir), base = fx.head(), tip = snap(fx, vcs, base, { "a.txt": "a\n" });
			vcs.fastForward(tip);
			expect([fx.head(), vcs.currentBranch(), fx.read("a.txt"), fx.status()]).toEqual([tip, "main", "a\n", ""]);
			expect(() => vcs.fastForward(vcs.commitTree(vcs.treeOf(base), [base], "sibling\n"))).toThrow(/merge --ff-only/);
			expect(fx.head()).toBe(tip);
		});
		await withGitFixture((fx) => {
			const vcs = openVcs(fx.dir), base = fx.head(), bytes = Buffer.from([0, 159, 146, 150, 0, 1, 2]), renamed = "a long enough line to be detected as a rename\nsecond line\n";
			const tip = snap(fx, vcs, base, { "new.txt": "new\n", "gone.txt": null, "rename-me.txt": null, "renamed.txt": renamed, "edit.txt": "edited\n", "image.bin": bytes });
			const indexBefore = readFileSync(join(fx.commonDir, "index"));
			vcs.applyDiff(base, tip);
			expect([fx.head(), fx.git("diff", "--cached", "--name-only"), readFileSync(join(fx.commonDir, "index")).equals(indexBefore), fx.read("new.txt"), fx.read("renamed.txt"), fx.read("edit.txt"), existsSync(join(fx.dir, "gone.txt")), existsSync(join(fx.dir, "rename-me.txt")), readFileSync(join(fx.dir, "image.bin")).equals(bytes)])
				.toEqual([base, "", true, "new\n", renamed, "edited\n", false, false, true]);
			fx.git("add", "-A"); expect(fx.git("write-tree")).toBe(vcs.treeOf(tip));
		}, { "README.md": "# r\n", "gone.txt": "gone\n", "rename-me.txt": "a long enough line to be detected as a rename\nsecond line\n", "edit.txt": "edit\n", "image.bin": "\0old\0" });
	});

	it("retries transient .lock contention, fails fast on stuck locks/CAS conflicts, and isolates concurrent runs", async () => {
		await untouched((fx, vcs) => {
			const head = fx.head(), next = vcs.commitTree(vcs.treeOf(head), [head], "next\n"), ref = "refs/herder/run-lock/integration";
			withTransientLock(join(fx.commonDir, "refs/herder/run-lock/integration.lock"), 40, () => vcs.updateRef(ref, head, null)); expect(vcs.readRef(ref)).toBe(head);
			fx.git("pack-refs", "--all"); withTransientLock(join(fx.commonDir, "packed-refs.lock"), 40, () => vcs.deleteRefs("refs/herder/run-lock")); expect(vcs.readRef(ref)).toBeNull();
			withWt(fx, vcs, head, (wt) => {
				const wtGitDir = realpathSync(fx.git("-C", wt, "rev-parse", "--path-format=absolute", "--git-dir")); put(wt, { "contended.txt": "ok\n" });
				let s: string | null = null; withTransientLock(join(wtGitDir, "index.lock"), 40, () => { s = vcs.snapshot(wt, "contended\n", head); }); expect(s).toMatch(SHA40);
			}, "s1");
			const stuck = join(fx.commonDir, "refs/herder/run-stuck/integration.lock"); put(dirname(stuck), { "integration.lock": "" });
			try { expect(() => vcs.updateRef("refs/herder/run-stuck/integration", head, null)).toThrow(GitError); } finally { rmSync(stuck, { force: true }); }
			vcs.updateRef("refs/herder/run-cas/integration", head, null); const started = performance.now();
			expect(() => vcs.updateRef("refs/herder/run-cas/integration", next, null)).toThrow(RefConflictError);
			expect(performance.now() - started).toBeLessThan(200); vcs.deleteRefs("refs/herder/run-cas");
		});
		await untouched((fx) => {
			const vcsA = openVcs(fx.dir), vcsB = openVcs(fx.dir), base = fx.head(), runA = "20260101-000000-aaaa", runB = "20260101-000000-bbbb";
			const [a1, a2, b1, b2] = [slot(fx, "s1", runA), slot(fx, "s2", runA), slot(fx, "s1", runB), slot(fx, "s2", runB)];
			for (const [v, wt, f] of [[vcsA, a1, "a1"], [vcsB, b1, "b1"], [vcsA, a2, "a2"], [vcsB, b2, "b2"]] as const) { v.addWorktree(wt, base); put(wt, { [`${f}.txt`]: `${f}\n` }); }
			const [cA1, cB1, cA2, cB2] = [vcsA.snapshot(a1, "a1\n", base)!, vcsB.snapshot(b1, "b1\n", base)!, vcsA.snapshot(a2, "a2\n", base)!, vcsB.snapshot(b2, "b2\n", base)!];
			const refs = (r: string) => [`refs/herder/${r}/base`, `refs/herder/${r}/integration`, `refs/herder/${r}/steps/s1`, `refs/herder/${r}/steps/s2`] as const;
			for (const [v, r, c1] of [[vcsA, runA, cA1], [vcsB, runB, cB1]] as const) { v.updateRef(`refs/herder/${r}/base`, base, null); v.updateRef(`refs/herder/${r}/integration`, c1, null); v.updateRef(`refs/herder/${r}/steps/s1`, c1, null); }
			fx.git("pack-refs", "--all");
			for (const [v, r, c1, c2] of [[vcsA, runA, cA1, cA2], [vcsB, runB, cB1, cB2]] as const) { v.updateRef(`refs/herder/${r}/integration`, c2, c1); v.updateRef(`refs/herder/${r}/steps/s2`, c2, null); }

			vcsA.removeWorktree(join(herderRoot(fx), runA)); vcsA.deleteRefs(`refs/herder/${runA}`);
			expect([existsSync(join(herderRoot(fx), runA)), wtList(fx).includes(a1), wtList(fx).includes(a2), refs(runA).map((r) => vcsA.readRef(r))]).toEqual([false, false, false, [null, null, null, null]]);
			expect([existsSync(b1), existsSync(b2), wtList(fx).includes(b1), wtList(fx).includes(b2), vcsB.worktreeHead(b1), vcsB.worktreeHead(b2), vcsB.isClean(b1), vcsB.isClean(b2), refs(runB).map((r) => vcsB.readRef(r))])
				.toEqual([true, true, true, true, cB1, cB2, true, true, [base, cB2, cB1, cB2]]);
			put(b1, { "b1-more.txt": "more\n" }); expect(vcsB.snapshot(b1, "b1-more\n", cB1)!).toMatch(SHA40);
			vcsB.removeWorktree(join(herderRoot(fx), runB)); vcsB.deleteRefs(`refs/herder/${runB}`);
			expect([existsSync(join(herderRoot(fx), runB)), vcsB.readRef(`refs/herder/${runB}/integration`)]).toEqual([false, null]);
		});
	});
});

function withTransientLock(lockPath: string, delayMs: number, fn: () => void): void {
	put(dirname(lockPath), { [lockPath.split("/").at(-1)!]: "" });
	const state = new Int32Array(new SharedArrayBuffer(4));
	const worker = new Worker(`const { rmSync } = require("node:fs"), { workerData: { lockPath, delayMs, state } } = require("node:worker_threads"); Atomics.store(state, 0, 1); Atomics.notify(state, 0); Atomics.wait(state, 0, 1, delayMs); try { rmSync(lockPath, { force: true }); } finally { Atomics.store(state, 0, 2); Atomics.notify(state, 0); }`, { eval: true, workerData: { lockPath, delayMs, state } });
	try { while (Atomics.load(state, 0) === 0) if (Atomics.wait(state, 0, 0, 5000) === "timed-out") throw new Error("lock worker did not start"); fn(); }
	finally { Atomics.compareExchange(state, 0, 1, 3); Atomics.notify(state, 0); for (let c = Atomics.load(state, 0); c !== 2; c = Atomics.load(state, 0)) if (Atomics.wait(state, 0, c, 5000) === "timed-out") break; rmSync(lockPath, { force: true }); void worker.terminate(); }
}
