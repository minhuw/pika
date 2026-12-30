import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentInfo, FileReview } from "@pika/protocol/protocol";
import { describe, expect, it, vi } from "vitest";
import { isInternalOrchestrationWorktree, parseWorktrees } from "../src/checkouts.ts";
import { reviewGuard } from "../src/review-guard.ts";
import { legacyReviewWorktreeParent, reviewWorktreeParent, treeIdentity } from "../src/review-worktree.ts";
import { createDaemonTestEnv, REAL_AGENT_WORKER, tempWorkspace } from "./support.ts";
import { cleanups, decision, fixture, git, hash, init, read, snapshot } from "./review-setup.ts";

describe("Review of local Markdown", () => {
	it("blocks the running agent by real path only on its next edit, with a detached copy of the bytes on disk", async () => {
		const f = fixture();
		const alias = join(f.dir, "alias.md");
		symlinkSync("Note.md", alias);
		writeFileSync(f.path, "staged\n");
		git(f.dir, "add", "Note.md");
		const raw = "\ufeffdirty\r\n![a](image.png)\r\n";
		writeFileSync(f.path, raw);
		writeFileSync(join(f.dir, "image.png"), "image");
		writeFileSync(join(f.dir, "private"), "unrelated");
		const before = snapshot(f.dir);
		expect((await f.list()).mode).toBe("direct");
		expect(await f.tool(alias)).toBeUndefined();
		await f.start(alias);
		expect(existsSync(join(f.dir, ".git/pika"))).toBe(false);
		expect(await f.tool(join(f.dir, "other.md"))).toBeUndefined();
		const reasons = await Promise.all([f.tool(), f.tool(alias)]);
		const { proposals } = await f.list(alias);
		const p = proposals[0]!;
		expect(proposals).toHaveLength(1);
		expect(reasons[0]).toContain(p.copyPath);
		expect(reasons[0]).toEqual(reasons[1]);
		expect(read(p.copyPath)).toBe(raw);
		expect(read(p.basePath)).toBe(raw);
		expect(read(join(p.tree, "image.png"))).toBe("image");
		expect(existsSync(join(p.tree, "private"))).toBe(false);
		const trees = parseWorktrees(git(f.dir, "worktree", "list", "--porcelain", "-z").toString());
		expect(trees).toHaveLength(2);
		expect(trees[1]!.detached).toBe(true);
		expect(isInternalOrchestrationWorktree(trees[1]!, join(f.dir, ".git"))).toBe(true);
		expect(await f.tool(p.copyPath)).toBeUndefined();
		expect(await f.tool(p.basePath)).toContain("base");
		f.changed.mockClear();
		writeFileSync(p.copyPath, "proposal");
		await vi.waitFor(() => expect(f.changed).toHaveBeenCalledWith(f.path));
		git(p.tree, "commit", "-qam", "only the copy");
		expect(read(p.basePath)).toBe(raw);
		expect(snapshot(f.dir)).toEqual(before);
		await f.restart();
		expect((await f.list()).proposals[0]?.id).toEqual(p.id);
		expect(await f.tool()).toContain(p.copyPath);
		await f.set({ kind: "mode", mode: "direct" });
		expect(await f.tool()).toBeUndefined();
		expect((await f.list()).proposals).toHaveLength(1);
		expect(await f.tool(p.copyPath)).toContain("Direct");
		await f.set({ kind: "reject", ...decision(p, raw) });
		expect(existsSync(p.tree)).toBe(true);
		expect((await f.list()).proposals[0]?.headChanged).toBe(true);
		expect(snapshot(f.dir)).toEqual(before);
	});

	it("takes untracked documents and binds a separate proposal to each conversation", async () => {
		const f = fixture();
		const path = join(f.dir, "未提交.markdown");
		writeFileSync(path, "未提交");
		const before = snapshot(f.dir);
		await f.start(path);
		const first = await f.prepare("agent", path);
		const second = await f.prepare("other", path);
		expect(first.tree).not.toBe(second.tree);
		expect(read(second.copyPath)).toBe("未提交");
		expect(await f.tool(second.copyPath)).toContain("another conversation");
		await f.turn("end");
		expect(existsSync(first.tree)).toBe(false);
		expect(existsSync(second.tree)).toBe(true);
		expect(snapshot(f.dir)).toEqual(before);
	});

	it("keeps a live working directory, then cleans up the empty copy on restart", async () => {
		const f = fixture();
		await f.start();
		const p = await f.prepare();
		f.inUse.mockReturnValue(true);
		await f.turn("end");
		expect((await f.list()).proposals[0]?.state).toBe("settled");
		f.inUse.mockReturnValue(false);
		await f.restart();
		expect((await f.list()).proposals).toHaveLength(0);
		expect(existsSync(p.tree)).toBe(false);
	});

	it("advances the base only after the owner's safe-write, rejects stale decisions and settles without moving HEAD or staging", async () => {
		const f = fixture();
		await f.start();
		const p = await f.prepare();
		const before = snapshot(f.dir);
		const owner = read(f.path);
		const partial = owner.replace("one", "first");
		const all = partial.replace("three", "last");
		writeFileSync(p.copyPath, all);
		const accept = { kind: "accept" as const, ...decision(p, partial), savedHash: hash(partial) };
		await expect(f.set(accept)).rejects.toThrow(/saved file/);
		expect(read(p.basePath)).toBe(owner);
		await f.files.write(f.path, Buffer.from(partial), { hash: hash(owner) });
		await f.set(accept);
		expect(read(p.basePath)).toBe(partial);
		expect(read(p.copyPath)).toBe(all);
		await expect(f.set(accept)).rejects.toThrow(/proposal changed/);
		await f.turn("start");
		await f.set({ kind: "reject", ...decision(p, partial) });
		expect(existsSync(p.tree)).toBe(true);
		await f.turn("end");
		expect(existsSync(p.tree)).toBe(false);
		expect(read(f.path)).toBe(partial);
		expect(snapshot(f.dir)).toEqual({ ...before, status: Buffer.from(" M Note.md\0") });
	});

	it("merges on the next turn and keeps both sides of a conflict", async () => {
		const f = fixture();
		await f.start();
		const p = await f.prepare();
		writeFileSync(p.copyPath, "one\ntwo\nlast\n");
		writeFileSync(f.path, "first\ntwo\nthree\n");
		await f.turn("start");
		expect((await f.list()).proposals[0]?.issue).toBeUndefined();
		expect(read(p.basePath)).toBe(read(f.path));
		expect(read(p.copyPath)).toBe("first\ntwo\nlast\n");
		writeFileSync(f.path, "first\ntwo\nmine\n");
		await f.turn("start");
		expect(read(p.basePath)).toBe("first\ntwo\nthree\n");
		expect(read(p.copyPath)).toBe("first\ntwo\nlast\n");
		expect(read(f.path)).toBe("first\ntwo\nmine\n");
	});

	it("never recreates a renamed file, merges across branches or removes a replacement worktree", async () => {
		const f = fixture();
		await f.start();
		const p = await f.prepare();
		writeFileSync(p.copyPath, "theirs");
		const alias = join(f.dir, "symlink.md");
		symlinkSync("Note.md", alias);
		renameSync(f.path, `${f.path}.moved`);
		await f.turn("start");
		expect((await f.list()).issue).toMatch(/deleted or renamed/);
		await expect(f.tool()).rejects.toThrow();
		await expect(f.tool(alias)).rejects.toThrow();
		expect(existsSync(f.path)).toBe(false);
		renameSync(`${f.path}.moved`, f.path);
		git(f.dir, "switch", "-qc", "another");
		await f.turn("start");
		expect((await f.list()).proposals[0]?.issue).toMatch(/branch/);
		await expect(f.set({ kind: "accept", ...decision(p, "theirs"), savedHash: hash(read(f.path)) })).rejects.toThrow(/branch/);
		expect(read(p.copyPath)).toBe("theirs");
		// Move our own copy away, then put a completely different, detached worktree at the old name.
		git(f.dir, "worktree", "move", p.tree, `${p.tree}-moved`);
		git(f.dir, "worktree", "add", "--detach", p.tree, "HEAD");
		await f.restart();
		await f.turn("end");
		expect(existsSync(join(p.tree, ".git"))).toBe(true);
		expect((await f.list()).proposals[0]?.issue).toBeTruthy();
	});

	it("keeps the switch on when no copy can be created, and refuses non-checkouts, binary and oversized files", async () => {
		const f = fixture();
		const other = tempWorkspace();
		cleanups.push(other.cleanup);
		const path = join(other.dir, "outside.md");
		writeFileSync(path, "ok");
		await expect(f.start(path)).rejects.toThrow(/Git checkout/);
		writeFileSync(f.path, Buffer.from([255]));
		await expect(f.start()).rejects.toThrow(/UTF-8/);
		writeFileSync(f.path, Buffer.alloc(524289, 65));
		await expect(f.start()).rejects.toThrow(/512/);
		writeFileSync(f.path, "safe");
		await f.start();
		mkdirSync(join(f.dir, ".git/pika/worktrees"), { recursive: true });
		symlinkSync(other.dir, join(f.dir, ".git/pika/worktrees/review"));
		await expect(f.tool()).rejects.toThrow(/storage moved/);
		expect(read(f.path)).toBe("safe");
		expect((await f.list()).mode).toBe("review");
	});

	it("creates copies under .git/pika/worktrees/review while verifying and cleaning up legacy .git/pika/review receipts", async () => {
		const f = fixture();
		const root = realpathSync(f.dir);
		const common = realpathSync(join(f.dir, ".git"));
		const head = git(f.dir, "rev-parse", "--verify", "HEAD").toString().trim();
		const original = read(f.path);

		// Create a new copy and confirm it lives under <common>/pika/worktrees/review/<id>.
		await f.start();
		const fresh = await f.prepare();
		expect(fresh.tree).toBe(join(reviewWorktreeParent(common), fresh.id, "tree"));
		await expect(f.start(fresh.copyPath)).rejects.toThrow(/original checkout/);
		await f.turn("end");
		expect(existsSync(fresh.tree)).toBe(false);

		// Seed a legacy <common>/pika/review/<id> copy and receipt directly on disk.
		const legacyId = randomUUID();
		const legacyFolder = join(legacyReviewWorktreeParent(common), legacyId);
		const legacyTree = join(legacyFolder, "tree");
		const legacyBase = join(legacyFolder, "base");
		const legacyCopyPath = join(legacyTree, "Note.md");
		mkdirSync(legacyFolder, { recursive: true, mode: 0o700 });
		writeFileSync(legacyBase, original, { mode: 0o600 });
		git(f.dir, "worktree", "add", "--detach", "--", legacyTree, head);
		const legacyAdmin = realpathSync(git(legacyTree, "rev-parse", "--absolute-git-dir").toString().trim());
		const legacyIdentity = await treeIdentity(legacyTree);
		writeFileSync(legacyCopyPath, "one\nlegacy-change\nthree\n");

		// Also seed an interrupted removal receipt at a second legacy <common>/pika/review/<id> path.
		const interruptedId = randomUUID();
		const interruptedFolder = join(legacyReviewWorktreeParent(common), interruptedId);
		const interruptedTree = join(interruptedFolder, "tree");
		const interruptedBase = join(interruptedFolder, "base");
		const interruptedCopyPath = join(interruptedTree, "Note.md");
		mkdirSync(interruptedFolder, { recursive: true, mode: 0o700 });
		writeFileSync(interruptedBase, original, { mode: 0o600 });
		git(f.dir, "worktree", "add", "--detach", "--", interruptedTree, head);
		const interruptedAdmin = realpathSync(git(interruptedTree, "rev-parse", "--absolute-git-dir").toString().trim());
		const interruptedIdentity = await treeIdentity(interruptedTree);
		rmSync(interruptedTree, { recursive: true });

		const now = Date.now();
		writeFileSync(
			join(f.home.home, "file-review.json"),
			JSON.stringify({
				version: 1,
				review: [f.path],
				copies: [
					{
						id: legacyId,
						agentId: "agent",
						sessionId: "session",
						turnId: "turn",
						path: f.path,
						root,
						common,
						branch: "refs/heads/main",
						tree: legacyTree,
						basePath: legacyBase,
						copyPath: legacyCopyPath,
						head,
						identity: legacyIdentity,
						admin: legacyAdmin,
						createdAt: now,
						updatedAt: now,
					},
					{
						id: interruptedId,
						agentId: "interrupted",
						sessionId: "session-2",
						turnId: "turn-2",
						path: f.path,
						root,
						common,
						branch: "refs/heads/main",
						tree: interruptedTree,
						basePath: interruptedBase,
						copyPath: interruptedCopyPath,
						head,
						identity: interruptedIdentity,
						admin: interruptedAdmin,
						phase: "removing",
						createdAt: now,
						updatedAt: now,
					},
				],
			}),
		);

		await f.restart();
		// Listing waits behind recovery on the same document queue.
		const listed = await f.list();
		// Interrupted legacy copy is cleaned up automatically on recovery.
		expect(existsSync(interruptedFolder)).toBe(false);
		expect(existsSync(interruptedAdmin)).toBe(false);

		// Open legacy copy verifies cleanly and blocks checkout() inside the legacy tree.
		expect(listed.proposals).toHaveLength(1);
		expect(listed.proposals[0]).toMatchObject({ id: legacyId, tree: legacyTree, state: "open" });
		expect(listed.proposals[0]?.issue).toBeUndefined();
		await expect(f.start(legacyCopyPath)).rejects.toThrow(/original checkout/);
		expect(await f.tool(legacyCopyPath)).toBeUndefined();

		// Settling the legacy copy removes its worktree, base file, and legacy folder cleanly.
		await f.set({ kind: "reject", ...decision(listed.proposals[0]!, original) });
		expect((await f.list()).proposals).toEqual([]);
		expect(existsSync(legacyTree)).toBe(false);
		expect(existsSync(legacyFolder)).toBe(false);
		expect(git(f.dir, "worktree", "list", "--porcelain").toString().match(/^worktree /gm)).toHaveLength(1);
		expect(await f.tool(legacyCopyPath)).toMatch(/closed/);
	});

	it("checks both tools in the child hook and fails closed on IPC errors", async () => {
		const call = vi.fn(async () => { throw new Error("disk full"); });
		const { child } = reviewGuard(call);
		let tool!: (event: unknown, ctx: unknown) => Promise<unknown>;
		child({ on: (_: string, handler: typeof tool) => { tool = handler; } } as never);
		for (const toolName of ["write", "edit"]) {
			expect(await tool({ toolName, input: { file_path: "@a\u00a0b.md" } }, { cwd: "/tmp" })).toMatchObject({ block: true });
			expect(call).toHaveBeenCalledWith(expect.objectContaining({ path: "/tmp/a b.md" }));
		}
		expect(await tool({ toolName: "read", input: {} }, { cwd: "/tmp" })).toBeUndefined();
	});

	it("starts a real agent in a prepared tree and reads its relative edit back as the proposal", async () => {
		const env = createDaemonTestEnv({ server: null, agentOptions: {
			workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false,
		} });
		cleanups.push(() => env.cleanup());
		const path = init(env.workspace.dir);
		const owner = env.connect("admin");
		const agentId = "prepared";
		await owner.request("review.set", { path, change: { kind: "mode", mode: "review" } });
		const prepared = await owner.request<FileReview>("review.set", { path, change: { kind: "prepare", agentId } });
		const copy = prepared.proposals[0]!;
		await owner.request("agent.spawn", { agentId, profile: { kind: "coding", cwd: copy.tree } });
		await owner.request("agent.attach", { agentId });
		// The foreground host lives inside the tree. It must not block its own refresh.
		git(env.workspace.dir, "switch", "-qc", "next");
		writeFileSync(path, "new branch\ntwo\nthree\n");
		git(env.workspace.dir, "commit", "-qam", "new contents");
		await owner.request("agent.command", { agentId, command: {
			type: "prompt", message: '__FAUX_CALL_TOOL__ edit {"path":"Note.md","edits":[{"oldText":"two","newText":"second"}]}',
		} });
		await vi.waitFor(() => expect(read(copy.copyPath)).toBe("new branch\nsecond\nthree\n"), { timeout: 15_000 });
		expect(read(path)).toBe("new branch\ntwo\nthree\n");
		expect(read(copy.basePath)).toBe(read(path));
		const after = await owner.request<FileReview>("review.list", { path });
		expect(after.proposals[0]?.state).toBe("open");
		expect(after.proposals[0]?.sessionId).toBeTruthy();
		expect(after.proposals[0]?.id).toBe(copy.id);
		expect(after.proposals[0]?.otherFiles ?? []).not.toContain(".pi/scratch/.gitignore");
		await expect(owner.request("review.set", { path, change: {kind:"discard", proposalId:copy.id, remove:true} })).rejects.toThrow(/conversation.*prepared.*delete/i);
		expect(existsSync(copy.tree)).toBe(true);
	});

	it("refuses a real Pi write after a second window turns Review on, and sends both windows the change", async () => {
		const env = createDaemonTestEnv({ server: null, agentOptions: {
			workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: true,
		} });
		cleanups.push(() => env.cleanup());
		const path = init(env.workspace.dir);
		const one = env.connect("admin", "one");
		const two = env.connect("admin", "two");
		const { agent } = await one.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir } });
		await one.request("agent.attach", { agentId: agent.agentId });
		await two.request("review.set", { path, change: { kind: "mode", mode: "review" } });
		for (const client of [one, two]) await client.inbox.waitFor(m => m.type === "review.changed" && m.path === path);
		await one.request("agent.command", { agentId: agent.agentId, command: {
			type: "prompt", message: '__FAUX_CALL_TOOL__ write {"path":"Note.md","content":"proposed"} __FAUX_THEN_SLEEP__ 3000',
		} });
		await one.inbox.waitFor(m => m.type === "agent.event" && JSON.stringify(m).includes("Work on the copy at"), 15_000);
		const result = await two.request<FileReview>("review.list", { path });
		expect(result.proposals[0]?.agentId).toBe(agent.agentId);
		expect(read(result.proposals[0]!.copyPath)).toBe("one\ntwo\nthree\n");
		expect(read(path)).toBe("one\ntwo\nthree\n");
	});
});
