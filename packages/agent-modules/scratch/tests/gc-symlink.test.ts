import * as fs from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureScratchClosure } from "../policy.ts";
import {
	inspectScratchSafety,
	readRegistry,
	registerProjectInIndex,
	registryFilePath,
	type ScratchEntry,
	type ScratchSafetyReport,
} from "../registry.ts";
import { commitFile, createBareRemote, createScratchSandbox, git, initGitRepo, type ScratchSandbox } from "./support/session-harness.ts";

let sb: ScratchSandbox;
let otherProjectCwd: string;
let wsRoot: string;

beforeEach(async () => {
	sb = await createScratchSandbox("pi-workspace-gc-symlink-");
	otherProjectCwd = path.join(sb.sandboxRoot, "other-project");
	await mkdir(otherProjectCwd, { recursive: true });
	wsRoot = await ensureScratchClosure(sb.projectCwd);
});
afterEach(async () => sb.cleanup());

const cloneCleanRepo = (dir: string) => git(sb.sandboxRoot, ["clone", createBareRemote(sb.sandboxRoot, "origin"), dir]);
const entryAt = (name: string, dir: string): ScratchEntry => {
	const epoch = new Date(0).toISOString();
	return { name, path: dir, createdAt: epoch, lastAccessedAt: epoch, pinned: false, ttlMs: 0 };
};
const statusAt = async (dir: string) => (await inspectScratchSafety(entryAt(path.basename(dir), dir))).status;
const paths = (reports: ScratchSafetyReport[]) => reports.map((r) => r.entry.path).sort();

const GC_MODES = [
	{ flags: "--dry-run", dryRun: true, allProjects: false },
	{ flags: "(no flags)", dryRun: false, allProjects: false },
	{ flags: "--dry-run --all", dryRun: true, allProjects: true },
	{ flags: "--all", dryRun: false, allProjects: true },
];

describe("gc.ts & registry.ts — symlinked .pi/scratch/<name> entries", () => {
	for (const { where, linkTo } of [
		{ where: "outside the project", linkTo: () => sb.outsideDir },
		{ where: "inside the project but outside .pi/scratch", linkTo: () => path.join("..", "..") },
	]) {
		it.each(GC_MODES)(`gc $flags keeps the targets of links to directories ${where}`, async ({ dryRun, allProjects }) => {
			const [repoDir, emptyDir] = [path.resolve(wsRoot, linkTo(), "src"), path.resolve(wsRoot, linkTo(), "empty")];
			cloneCleanRepo(repoDir);
			await mkdir(emptyDir);
			expect([await statusAt(repoDir), await statusAt(emptyDir)]).toEqual(["SAFE", "SAFE"]);

			const [repoLink, emptyLink] = [path.join(wsRoot, "repo-link"), path.join(wsRoot, "empty-link")];
			await Promise.all([symlink(path.join(linkTo(), "src"), repoLink), symlink(path.join(linkTo(), "empty"), emptyLink)]);
			await registerProjectInIndex(sb.projectCwd, sb.agentDir);
			const res = await sb.gc({ cwd: allProjects ? otherProjectCwd : sb.projectCwd, dryRun, allProjects });
			expect({
				removed: paths(res.removed),
				kept: paths(res.kept),
				repoFile: fs.existsSync(path.join(repoDir, "README.md")),
				emptyDir: fs.existsSync(emptyDir),
				links: [fs.lstatSync(repoLink).isSymbolicLink(), fs.lstatSync(emptyLink).isSymbolicLink()],
				registry: await readRegistry(sb.projectCwd),
			}).toEqual({ removed: [], kept: [], repoFile: true, emptyDir: true, links: [true, true], registry: [] });
		});
	}

	it("keeps a clean linked git worktree behind a symlinked entry", async () => {
		const mainRepo = path.join(sb.sandboxRoot, "main-repo");
		initGitRepo(mainRepo);
		commitFile(mainRepo, "main.ts", "console.log('main');\n");
		const wt = path.join(sb.outsideDir, "wt");
		git(mainRepo, ["worktree", "add", "-b", "wt-branch", wt, "HEAD"]);
		expect(await statusAt(wt)).toBe("SAFE");
		await symlink(wt, path.join(wsRoot, "wt-link"));

		for (const dryRun of [true, false]) {
			const res = await sb.gc({ dryRun });
			expect([paths(res.removed), fs.existsSync(path.join(wt, "main.ts"))]).toEqual([[], true]);
		}
		expect(git(mainRepo, ["worktree", "list"])).toContain("wt-branch");
	});

	it("never offers a symlinked entry for review, so 'Remove anyway' cannot reach its target", async () => {
		const notes = path.join(sb.outsideDir, "notes.md");
		await writeFile(notes, "# keep me\n", "utf8");
		expect(await statusAt(sb.outsideDir)).toBe("REVIEW");
		await symlink(sb.outsideDir, path.join(wsRoot, "link"));

		const reviewed: string[] = [];
		const res = await sb.gc({ confirmReview: async (r) => (reviewed.push(r.entry.path), "remove") });
		expect([paths(res.removed), reviewed, fs.existsSync(notes)]).toEqual([[], [], true]);
	});

	it("does not remove a pinned workspace through a link to it", async () => {
		const { entry: pinned } = await sb.touch({ name: "pinned-ws", pinned: true });
		await symlink("pinned-ws", path.join(wsRoot, "alias"));
		const res = await sb.gc();
		expect([paths(res.removed), paths(res.kept), fs.existsSync(pinned.path)]).toEqual([[], [pinned.path], true]);
	});

	it("does not follow a registry entry whose path was edited to point outside", async () => {
		const repoDir = path.join(sb.outsideDir, "src");
		cloneCleanRepo(repoDir);
		const editedDir = path.join(wsRoot, "edited");
		await symlink(repoDir, path.join(wsRoot, "link"));

		for (const dryRun of [true, false]) {
			await mkdir(editedDir, { recursive: true });
			await writeFile(
				registryFilePath(sb.projectCwd),
				JSON.stringify({ workspaces: ["edited", "ghost", "link"].map((n) => entryAt(n, repoDir)) }),
				"utf8",
			);
			const res = await sb.gc({ dryRun });
			expect([paths(res.removed), fs.existsSync(path.join(repoDir, "README.md")), fs.existsSync(editedDir)]).toEqual([
				[editedDir],
				true,
				dryRun,
			]);
		}
		expect(await readRegistry(sb.projectCwd)).toEqual([]);
	});

	it("refuses to remove a workspace that became a symlink while it was under review", async () => {
		const { entry: plain } = await sb.touch({ name: "plain" });
		await writeFile(path.join(plain.path, "draft.md"), "draft\n", "utf8");
		const mainRepo = path.join(sb.sandboxRoot, "main-repo");
		initGitRepo(mainRepo);
		commitFile(mainRepo, "main.ts", "console.log('main');\n");
		const [worktree, userWt] = [path.join(wsRoot, "worktree"), path.join(sb.outsideDir, "wt")];
		git(mainRepo, ["worktree", "add", "-b", "ws-branch", worktree, "HEAD"]);
		git(mainRepo, ["worktree", "add", "-b", "user-branch", userWt, "HEAD"]);
		const userFile = path.join(userWt, "wip.txt");
		await Promise.all([
			writeFile(path.join(worktree, "untracked.txt"), "dirty\n", "utf8"),
			writeFile(userFile, "work in progress\n", "utf8"),
		]);

		for (const swapped of [plain.path, worktree]) {
			await expect(
				sb.gc({
					confirmReview: async (r) => {
						if (r.entry.path !== swapped) return "skip";
						await rm(swapped, { recursive: true, force: true });
						await symlink(userWt, swapped);
						return "remove";
					},
				}),
			).rejects.toThrow(/Refusing to remove/);
			expect([fs.existsSync(userFile), fs.lstatSync(swapped).isSymbolicLink()]).toEqual([true, true]);
		}
		expect(git(mainRepo, ["worktree", "list"])).toContain("user-branch");
	});

	it("still removes real SAFE workspace directories next to a symlinked entry", async () => {
		const [{ entry: emptyWs }, { entry: cloneWs }] = [await sb.touch({ name: "real-empty" }), await sb.touch({ name: "real-clone" })];
		cloneCleanRepo(cloneWs.path);
		await symlink(sb.outsideDir, path.join(wsRoot, "link"));

		const dry = await sb.gc({ dryRun: true });
		expect([paths(dry.removed), fs.existsSync(emptyWs.path), fs.existsSync(path.join(cloneWs.path, "README.md"))]).toEqual([
			[cloneWs.path, emptyWs.path],
			true,
			true,
		]);
		const real = await sb.gc();
		expect([paths(real.removed), fs.existsSync(emptyWs.path), fs.existsSync(cloneWs.path), fs.existsSync(sb.outsideDir)]).toEqual([
			[cloneWs.path, emptyWs.path],
			false,
			false,
			true,
		]);
		expect(await readRegistry(sb.projectCwd)).toEqual([]);
	});
});
