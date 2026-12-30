import { describe, expect, it } from "vitest";
import { buildTargetOptions } from "../src/nodes/workspace/DraftThreadView";
import {
	isInternalOrchestrationWorktree,
	makesWorktrees,
	placeKey,
	placeOfTerminal,
	placePath,
	placeWords,
	splitPlace,
	worktreePathFor,
	worktreeSlug,
} from "../src/nodes/workspace/places";
import { OTHER } from "../src/nodes/workspace/store";
import { cid, fakeKey, folderCheckout, gitCheckout, rail, worktree } from "./support/checkouts";
import { DEFAULT_HOME as H } from "./support/workspace";

const row = (key: string, name: string | null, collapsed = false) => ({ key, name, collapsed, updatedAt: "2026-11-12T00:00:00Z" });

describe("places", () => {
	it("are a checkout and a worktree path, or Other", () => {
		const place = placeKey(cid("a"), `${H}/repo-fix`);
		expect([splitPlace(place), placePath(place), splitPlace(OTHER), placePath(OTHER)]).toEqual([
			{ checkoutId: cid("a"), worktreePath: `${H}/repo-fix` },
			`${H}/repo-fix`,
			undefined,
			undefined,
		]);
	});
	it("put a terminal where its node placed it, when that worktree is listed; else in Other", () => {
		const repo = gitCheckout("a", `${H}/repo`, { linked: [worktree(`${H}/repo-fix`, "fix")] });
		const { places } = rail("mac", [repo]);
		expect(placeOfTerminal(places, { checkoutId: repo.id, worktreePath: `${H}/repo-fix` })).toBe(placeKey(repo.id, `${H}/repo-fix`));
		for (const t of [{ checkoutId: repo.id, worktreePath: `${H}/repo-gone` }, { checkoutId: cid("f"), worktreePath: "/srv" }, {}])
			expect(placeOfTerminal(places, t)).toBe(OTHER);
	});
});

describe("new worktrees' folders (Orca's sanitizeWorktreeName)", () => {
	it("turn each run of other characters into one -, dropping leading and trailing . and -", () => {
		for (const [raw, slug] of [
			["feature/login", "feature-login"],
			["Fix #12: the  login", "Fix-12-the-login"],
			["-.hidden.-", "hidden"],
			["v1.2_rc", "v1.2_rc"],
			["///", ""],
		] as const)
			expect(worktreeSlug(raw), raw).toBe(slug);
	});
	it("go inside <commonDir>/pika/worktrees/user/<slug>", () => {
		const repo = gitCheckout("a", `${H}/code/atlas`);
		for (const [checkout, name, want] of [
			[repo, "feature/a", `${H}/code/atlas/.git/pika/worktrees/user/feature-a`],
			[repo, " feature/a ", `${H}/code/atlas/.git/pika/worktrees/user/feature-a`],
			[{ ...repo, commonDir: "/srv/atlas.git/" }, "x", "/srv/atlas.git/pika/worktrees/user/x"],
			[{ path: `${H}/code/atlas` }, "feature/a", `${H}/code/atlas/.git/pika/worktrees/user/feature-a`],
			[repo, "...", undefined],
		] as const) {
			expect(worktreePathFor(checkout, name)).toBe(want);
		}
	});
});

describe("a node's projects", () => {
	const repo = gitCheckout("a", `${H}/repo`, {
		linked: [worktree(`${H}/repo-fix`, "fix"), worktree(`${H}/repo-old`, undefined, { prunable: true })],
	});
	const clone = gitCheckout("b", `${H}/src/repo`, { name: "repo (src)", named: true });
	const fork = gitCheckout("c", `${H}/fork`, { repository: "https://github.com/someone/repo", project: "repo", name: "repo" });
	const notes = folderCheckout("d", `${H}/notes`),
		odd = folderCheckout("e", `${H}/odd`, { project: "..", name: ".." });
	const keyOf = (item: { repository?: string; project?: string; node: string }) => (item.project === ".." ? null : fakeKey(item));

	it("group checkouts by the server's key, in the list's order: clones together, a fork apart, no key alone", () => {
		const { projects } = rail("mac", [repo, clone, fork, notes, odd], [], keyOf);
		const [first, forked, folder, alone] = projects;
		expect(projects.map((p) => p.id)).toEqual([
			"repo:https://github.com/me/repo",
			"repo:https://github.com/someone/repo",
			"local:notes@node:mac",
			`checkout:${odd.id}`,
		]);
		expect(first!.checkouts.map((e) => e.checkout.id)).toEqual([repo.id, clone.id]);
		expect(first).toMatchObject({ showPaths: true, name: "repo", named: false });
		expect([forked!.showPaths, alone!.serverKey, folder!.serverKey, folder!.repository]).toEqual([
			false,
			null,
			"local:notes@node:mac",
			undefined,
		]);
	});
	it("name and fold a project as the server keeps it", () => {
		expect(rail("mac", [repo, clone], [row("repo:https://github.com/me/repo", "Atlas\u001b[31m", true)]).projects[0]).toMatchObject({
			name: "Atlas",
			named: true,
			collapsed: true,
		});
	});
	it("join checkouts whose key is not known yet by repository, and leave others alone", () => {
		const { projects } = rail("mac", [repo, clone, notes], [], () => undefined);
		expect([projects.map((p) => p.id), projects.every((p) => p.serverKey === null)]).toEqual([
			["pending:https://github.com/me/repo", `checkout:${notes.id}`],
			true,
		]);
	});
	it("make worktree cards: the main one first, branch as the meta line, a folder's own path", () => {
		const node = rail("mac", [repo, notes]);
		const cards = node.projects[0]!.checkouts[0]!.worktrees,
			folder = node.projects[1]!.checkouts[0]!.worktrees;
		expect(cards.map((c) => [c.title, c.meta, c.isMain, c.linked])).toEqual([
			["repo", "main", true, false],
			["repo-fix", "fix", false, true],
			["repo-old", "0123456", false, true],
		]);
		expect(cards[2]).toMatchObject({ detached: true, prunable: true, label: "0123456" });
		expect(folder).toEqual([
			expect.objectContaining({ place: placeKey(notes.id, notes.path), title: "notes", isMain: true, linked: false }),
		]);
		expect(folder[0]).not.toHaveProperty("meta");
		expect([placeWords(node.places.get(cards[1]!.place)), placeWords(node.places.get(folder[0]!.place)), node.places.size]).toEqual([
			"fix · repo",
			"notes",
			4,
		]);
		expect([makesWorktrees(repo), makesWorktrees(notes), makesWorktrees({ ...repo, worktrees: [worktree(`${H}/w`, "w")] })]).toEqual([
			true,
			false,
			false,
		]);
	});

	it("filters internal pika/worker/*, .git/herder/worktrees/*, and review slots out of rail cards and draft target pickers while keeping user worktrees visible", () => {
		const repoWithWorkers = gitCheckout("w", `${H}/tokenzhang.com`, {
			linked: [
				worktree(`${H}/tokenzhang.com/.git/herder/worktrees/workers/w-7-3795b7`, "pika/worker/w-7-3795b7"),
				worktree(`${H}/tokenzhang.com/.git/herder/worktrees/run-1/ro-abcdef123456`, undefined),
				worktree(`${H}/tokenzhang.com/.git/pika/worktrees/review/rev-1/tree`, undefined),
				worktree(`${H}/tokenzhang.com/.git/pika/review/550e8400-e29b-41d4-a716-446655440000/tree`, undefined),
				worktree(`${H}/tokenzhang.com/.git/pika/worktrees/user/feat-in-repo`, "feat/in-repo"),
				worktree(`${H}/tokenzhang.com-feat`, "feat/audit"),
			],
		});
		expect(isInternalOrchestrationWorktree(repoWithWorkers.worktrees[1]!, repoWithWorkers.commonDir)).toBe(true);
		expect(isInternalOrchestrationWorktree(repoWithWorkers.worktrees[2]!, repoWithWorkers.commonDir)).toBe(true);
		expect(isInternalOrchestrationWorktree(repoWithWorkers.worktrees[3]!, repoWithWorkers.commonDir)).toBe(true);
		expect(isInternalOrchestrationWorktree(repoWithWorkers.worktrees[4]!, repoWithWorkers.commonDir)).toBe(true);
		expect(isInternalOrchestrationWorktree(repoWithWorkers.worktrees[5]!, repoWithWorkers.commonDir)).toBe(false);
		expect(isInternalOrchestrationWorktree(repoWithWorkers.worktrees[6]!, repoWithWorkers.commonDir)).toBe(false);

		const node = rail("mac", [repoWithWorkers]);
		const cards = node.projects[0]!.checkouts[0]!.worktrees;
		expect(cards.map((c) => c.label)).toEqual(["main", "feat/in-repo", "feat/audit"]);

		const targets = buildTargetOptions([repoWithWorkers]);
		expect(targets.map((t) => t.branch)).toEqual(["main", "feat/in-repo", "feat/audit"]);
	});
});
