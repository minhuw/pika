/**
 * Item 48 Track H2: read-only Git history (`git.log`), commit-ref `fs.gitShow`, and ephemeral post-HEAD
 * draft snapshots (`fs.draftList` / `fs.draftSnapshot` / `fs.draftRead`).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	FILE_HISTORY_CAPABILITY, LIMITS, maxInnerJsonForFrame, utf8Length, type GitLogResult, type Results,
} from "@pika/protocol/protocol";
import type { Peer } from "../src/daemon.ts";
import { DraftHistory } from "../src/draft-history.ts";
import { Files } from "../src/files.ts";
import { createDaemonTestEnv, git, tempHome, tempWorkspace } from "./support.ts";

const cleanups: Array<() => unknown> = [];
afterAll(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const peer: Peer = { name: "test", closed: false, send: () => {}, buffered: () => 0 };

function makeFiles(): { files: Files; home: ReturnType<typeof tempHome>; work: { dir: string; cleanup: () => void } } {
	const home = tempHome();
	const work = tempWorkspace();
	const files = new Files({
		uploads: home.uploads,
		draftHistoryDir: home.draftHistoryDir,
		nodeHome: home.home,
		log: () => {},
	});
	cleanups.push(() => work.cleanup());
	cleanups.push(() => home.cleanup());
	cleanups.push(() => files.shutdown());
	return { files, home, work };
}

function writeCommit(repo: string, file: string, content: string, subject: string): string {
	writeFileSync(join(repo, file), content);
	git(repo, "add", file);
	git(repo, "commit", "-qm", subject);
	return git(repo, "rev-parse", "HEAD");
}

function tree(dir: string, prefix = ""): string[] {
	const out: string[] = [];
	const entries = readdirSync(prefix ? join(dir, prefix) : dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const entry of entries) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		out.push(rel);
		if (entry.isDirectory()) out.push(...tree(dir, rel));
	}
	return out;
}

function fakeGitDir(workDir: string, name: string, script?: string): string {
	const binDir = join(workDir, name);
	mkdirSync(binDir, { recursive: true });
	if (script !== undefined) {
		const executable = join(binDir, "git");
		writeFileSync(executable, script, { mode: 0o755 });
		chmodSync(executable, 0o755);
	}
	return binDir;
}

async function withPath(pathValue: string, run: () => Promise<void>): Promise<void> {
	const original = process.env.PATH;
	process.env.PATH = pathValue;
	try {
		await run();
	} finally {
		process.env.PATH = original;
	}
}

describe("local file history", () => {
	it("lists multi-commit history, paginates with a HEAD-pinned cursor, and keeps page 2 stable when HEAD advances", async () => {
		const { files, work } = makeFiles();
		const repo = join(work.dir, "repo");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const commits: string[] = [];
		for (let i = 1; i <= 7; i++) commits.push(writeCommit(repo, "doc.md", `version ${i}\n`, `change ${i}`));
		const file = join(repo, "doc.md");

		const all = await files.gitLog(file);
		expect(all.ok).toBe(true);
		expect(all.inRepo).toBe(true);
		expect(all.headCommit).toBe(commits[6]);
		expect(all.nextCursor).toBeUndefined();
		expect(all.entries).toHaveLength(7);
		expect(all.entries.map(entry => entry.subject)).toEqual(["change 7", "change 6", "change 5", "change 4", "change 3", "change 2", "change 1"]);
		expect(all.entries.map(entry => entry.commit)).toEqual([...commits].reverse());
		expect(all.entries.every(entry => entry.path === "doc.md")).toBe(true);
		expect(all.entries.every(entry => entry.author === "t" && entry.timestamp > 0)).toBe(true);

		// Page 1 (limit 2), then a new commit lands mid-scroll.
		const page1 = await files.gitLog(file, undefined, 2);
		expect(page1.entries.map(entry => entry.commit)).toEqual([commits[6], commits[5]]);
		expect(page1.nextCursor).toBe(`${commits[6]}:2`);
		const newest = writeCommit(repo, "doc.md", "version 8\n", "change 8");
		expect(newest).not.toBe(commits[6]);

		const page2 = await files.gitLog(file, page1.nextCursor, 2);
		expect(page2.ok).toBe(true);
		expect(page2.headCommit).toBe(newest);
		expect(page2.entries.map(entry => entry.commit)).toEqual([commits[4], commits[3]]);
		expect(page2.nextCursor).toBe(`${commits[6]}:4`);

		const rest = await files.gitLog(file, page2.nextCursor, 2);
		expect(rest.entries.map(entry => entry.commit)).toEqual([commits[2], commits[1]]);
		expect(rest.nextCursor).toBe(`${commits[6]}:6`);
		const last = await files.gitLog(file, rest.nextCursor, 2);
		expect(last.entries.map(entry => entry.commit)).toEqual([commits[0]]);
		expect(last.nextCursor).toBeUndefined();

		// A fresh scroll sees the new commit first.
		const fresh = await files.gitLog(file, undefined, 2);
		expect(fresh.entries.map(entry => entry.commit)).toEqual([newest, commits[6]]);

		// Request dispatch matches the direct method.
		const viaRequest = await files.request(peer, { type: "git.log", id: "g1", path: file, limit: 2 }) as GitLogResult;
		expect(viaRequest.entries.map(entry => entry.commit)).toEqual([newest, commits[6]]);

		// Limits clamp defensively when called directly; malformed and stale cursors reject cleanly.
		expect((await files.gitLog(file, undefined, 0)).entries).toHaveLength(1);
		expect((await files.gitLog(file, undefined, 999)).entries).toHaveLength(8);
		await expect(files.gitLog(file, "not-a-cursor")).rejects.toMatchObject({ code: "invalid" });
		await expect(files.gitLog(file, `${"f".repeat(40)}:0`)).rejects.toMatchObject({ code: "invalid" });
		await expect(files.gitLog(file, `${commits[6]}:${LIMITS.maxGitLogLimit * 100000}`)).rejects.toMatchObject({ code: "invalid" });
	});

	it("follows renames with git.log and reads pre-rename paths with fs.gitShow commit refs", async () => {
		const { files, work } = makeFiles();
		const repo = join(work.dir, "rename-repo");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const c1 = writeCommit(repo, "old name.txt", "v1\n", "add old");
		const c2 = writeCommit(repo, "old name.txt", "v2\n", "edit old");
		git(repo, "mv", "old name.txt", "new name.txt");
		git(repo, "commit", "-qm", "rename file");
		const c3 = git(repo, "rev-parse", "HEAD");
		const c4 = writeCommit(repo, "new name.txt", "v4\n", "edit new");
		const path = join(repo, "new name.txt");

		const log = await files.gitLog(path);
		expect(log.entries.map(entry => entry.subject)).toEqual(["edit new", "rename file", "edit old", "add old"]);
		expect(log.entries.map(entry => entry.path)).toEqual(["new name.txt", "new name.txt", "old name.txt", "old name.txt"]);
		expect(log.entries.map(entry => entry.commit)).toEqual([c4, c3, c2, c1]);

		const showOldAtC2 = await files.request(peer, {
			type: "fs.gitShow", id: "gs1", path, commit: c2, pathAtCommit: "old name.txt",
		}) as { encoding: string; data: string };
		expect(showOldAtC2).toEqual({ encoding: "utf8", data: "v2\n" });
		expect(await files.gitShow(path, undefined, undefined, { commit: c1, pathAtCommit: "old name.txt" })).toEqual({ encoding: "utf8", data: "v1\n" });
		// Without pathAtCommit, the current path resolves at commits where it existed.
		expect((await files.gitShow(path, undefined, undefined, { commit: c4 })).data).toBe("v4\n");
		await expect(files.gitShow(path, undefined, undefined, { commit: c2 })).rejects.toMatchObject({ code: "not_found" });
		// Abbreviated commit SHAs work too.
		expect((await files.gitShow(path, undefined, undefined, { commit: c2.slice(0, 8), pathAtCommit: "old name.txt" })).data).toBe("v2\n");
		// HEAD and index refs keep their existing behavior.
		expect((await files.gitShow(path, "HEAD")).data).toBe("v4\n");
		writeFileSync(path, "staged\n");
		git(repo, "add", "new name.txt");
		expect((await files.gitShow(path, "index")).data).toBe("staged\n");
		expect((await files.gitShow(path, "HEAD")).data).toBe("v4\n");

		// NUL-delimited parsing keeps spaces, quotes, and newlines in file names intact.
		const oddName = "odd \"name\"\nline.txt";
		writeFileSync(join(repo, oddName), "odd\n");
		git(repo, "add", oddName);
		git(repo, "commit", "-qm", "odd file name");
		const oddLog = await files.gitLog(join(repo, oddName));
		expect(oddLog.entries[0]).toMatchObject({ subject: "odd file name", path: oddName });
	});

	it("answers clean empty history for non-Git folders, unborn repos, and untracked files, and rejects unsafe refs", async () => {
		const { files, home, work } = makeFiles();
		const plain = join(work.dir, "plain");
		mkdirSync(plain, { recursive: true });
		const plainFile = join(plain, "note.txt");
		writeFileSync(plainFile, "hello\n");
		expect(await files.gitLog(plainFile)).toEqual({ ok: true, inRepo: false, headCommit: null, entries: [] });
		await expect(files.gitShow(plainFile, "HEAD")).rejects.toMatchObject({ code: "not_found" });

		const unborn = join(work.dir, "unborn");
		mkdirSync(unborn, { recursive: true });
		git(unborn, "init", "-q", "-b", "main");
		const unbornFile = join(unborn, "fresh.txt");
		writeFileSync(unbornFile, "fresh\n");
		expect(await files.gitLog(unbornFile)).toEqual({ ok: true, inRepo: true, headCommit: null, entries: [] });

		const repo = join(work.dir, "tracked");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const head = writeCommit(repo, "tracked.txt", "base\n", "base");
		const untracked = join(repo, "untracked.txt");
		writeFileSync(untracked, "new\n");
		expect(await files.gitLog(untracked)).toEqual({ ok: true, inRepo: true, headCommit: head, entries: [] });
		expect(await files.gitLog(join(repo, "tracked.txt"), undefined, 5)).toMatchObject({
			inRepo: true, headCommit: head, entries: [{ subject: "base", path: "tracked.txt" }],
		});

		await expect(files.gitLog(join(plain, "missing.txt"))).rejects.toMatchObject({ code: "not_found" });
		await expect(files.gitLog(plain)).rejects.toMatchObject({ code: "is_a_directory" });
		// Protected node-home paths are denied before any git command runs.
		await expect(files.gitLog(join(home.home, "secret.txt"))).rejects.toMatchObject({ code: "permission_denied" });
		await expect(files.draftList(join(home.home, "secret.txt"))).rejects.toMatchObject({ code: "permission_denied" });

		// Flag injection and traversal never reach git.
		const tracked = join(repo, "tracked.txt");
		for (const bad of ["--exec=touch /tmp/pika-evil", "-n1", "main", "abc123", "a".repeat(41), `${"a".repeat(39)}g`]) {
			await expect(files.gitShow(tracked, undefined, undefined, { commit: bad })).rejects.toMatchObject({ code: "invalid" });
		}
		for (const badPath of ["../secret", "a/../../b", "/etc/passwd", "a/./b", "a//b", "", "a\0b"]) {
			await expect(files.gitShow(tracked, undefined, undefined, { commit: head, pathAtCommit: badPath })).rejects.toMatchObject({ code: "invalid" });
		}
		await expect(files.gitShow(tracked, undefined, undefined, { commit: "f".repeat(40) })).rejects.toMatchObject({ code: "not_found" });
		await expect(files.draftRead(tracked, "bad-id")).rejects.toMatchObject({ code: "invalid" });
	});

	it("records post-HEAD drafts newest-first, dedupes unchanged/HEAD content, and purges immediately when HEAD moves", async () => {
		const { files, work } = makeFiles();
		const repo = join(work.dir, "draft-repo");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const c1 = writeCommit(repo, "notes.md", "base\n", "base");
		const file = join(repo, "notes.md");

		expect(await files.draftList(file)).toEqual({ headCommit: c1, drafts: [] });

		const first = await files.draftSnapshot(file, "edit one\n", "First edit", "You");
		expect(first.recorded).toBe(true);
		expect(first.headCommit).toBe(c1);
		expect(first.draft).toMatchObject({
			size: 9, sha256: createHash("sha256").update("edit one\n").digest("hex"), summary: "First edit", actor: "You",
		});
		const second = await files.draftSnapshot(file, "edit two\n", "Second edit");
		expect(second.recorded).toBe(true);
		expect(second.draft!.id).not.toBe(first.draft!.id);

		const listed = await files.draftList(file);
		expect(listed.headCommit).toBe(c1);
		expect(listed.drafts.map(draft => draft.id)).toEqual([second.draft!.id, first.draft!.id]);
		expect(await files.draftRead(file, first.draft!.id)).toEqual({
			content: "edit one\n",
			timestamp: first.draft!.timestamp,
			sha256: first.draft!.sha256,
			summary: "First edit",
			actor: "You",
		});
		expect((await files.draftRead(file, second.draft!.id)).content).toBe("edit two\n");

		// Identical consecutive save dedupes to the newest draft.
		const repeat = await files.draftSnapshot(file, "edit two\n", "Ignored");
		expect(repeat.recorded).toBe(false);
		expect(repeat.draft!.id).toBe(second.draft!.id);
		expect((await files.draftList(file)).drafts).toHaveLength(2);

		// Content matching HEAD's blob never creates a noisy draft.
		const atHead = await files.draftSnapshot(file, "base\n");
		expect(atHead.recorded).toBe(false);
		expect(atHead.draft).toBeUndefined();
		expect((await files.draftList(file)).drafts).toHaveLength(2);

		// Reading the file on disk works when no content is supplied.
		writeFileSync(file, "from disk\n");
		const fromDisk = await files.draftSnapshot(file, undefined, "Disk save");
		expect(fromDisk.recorded).toBe(true);
		expect((await files.draftRead(file, fromDisk.draft!.id)).content).toBe("from disk\n");

		// Advancing HEAD (a commit) immediately discards every pre-commit draft.
		const c2 = writeCommit(repo, "notes.md", "committed\n", "commit edits");
		expect(c2).not.toBe(c1);
		expect(await files.draftList(file)).toEqual({ headCommit: c2, drafts: [] });
		await expect(files.draftRead(file, second.draft!.id)).rejects.toMatchObject({ code: "not_found" });

		// New edits after the new commit record cleanly under the new HEAD.
		const afterCommit = await files.draftSnapshot(file, "after commit\n");
		expect(afterCommit.recorded).toBe(true);
		expect(afterCommit.headCommit).toBe(c2);
		expect(await files.draftList(file)).toMatchObject({ headCommit: c2, drafts: [{ id: afterCommit.draft!.id }] });

		// Switching branches (HEAD change) discards the previous branch's drafts on the next access.
		git(repo, "checkout", "-qb", "feature");
		const c3 = writeCommit(repo, "notes.md", "feature\n", "feature edit");
		expect(await files.draftList(file)).toEqual({ headCommit: c3, drafts: [] });
		const onFeature = await files.draftSnapshot(file, "feature draft\n");
		expect(onFeature.recorded).toBe(true);
		expect(onFeature.headCommit).toBe(c3);
		git(repo, "checkout", "-q", "main");
		expect(await files.draftList(file)).toEqual({ headCommit: c2, drafts: [] });
		await expect(files.draftRead(file, onFeature.draft!.id)).rejects.toMatchObject({ code: "not_found" });

		// Purging also happens before a record on the new HEAD.
		git(repo, "checkout", "-q", "feature");
		const featureAgain = await files.draftSnapshot(file, "feature draft 2\n");
		expect(featureAgain.headCommit).toBe(c3);
		git(repo, "checkout", "-q", "main");
		const mainRecord = await files.draftSnapshot(file, "main draft\n");
		expect(mainRecord.recorded).toBe(true);
		expect(mainRecord.headCommit).toBe(c2);
		const mainList = await files.draftList(file);
		expect(mainList.headCommit).toBe(c2);
		expect(mainList.drafts.map(draft => draft.id)).toEqual([mainRecord.draft!.id]);
	});

	it("keeps a bounded non-Git draft ring, rejects oversized snapshots, and never writes inside the user's repo", async () => {
		const { files, home, work } = makeFiles();
		const plain = join(work.dir, "plain");
		mkdirSync(plain, { recursive: true });
		const plainFile = join(plain, "notes.md");
		writeFileSync(plainFile, "start\n");
		const ids: string[] = [];
		for (let i = 0; i < LIMITS.maxDraftSnapshotsPerFile + 5; i++) {
			const result = await files.draftSnapshot(plainFile, `draft ${i}\n`);
			expect(result.recorded).toBe(true);
			expect(result.headCommit).toBeNull();
			ids.push(result.draft!.id);
		}
		const newest = ids.at(-1)!;
		const listed = await files.draftList(plainFile);
		expect(listed.headCommit).toBeNull();
		expect(listed.drafts).toHaveLength(LIMITS.maxDraftSnapshotsPerFile);
		expect(listed.drafts[0]!.id).toBe(newest);
		expect(listed.drafts.map(draft => draft.id)).toEqual([...ids].reverse().slice(0, LIMITS.maxDraftSnapshotsPerFile));
		await expect(files.draftRead(plainFile, ids[0]!)).rejects.toMatchObject({ code: "not_found" });
		expect((await files.draftRead(plainFile, newest)).content).toBe(`draft ${LIMITS.maxDraftSnapshotsPerFile + 4}\n`);

		// Single-snapshot raw size cap (512 KiB).
		await expect(files.draftSnapshot(plainFile, "x".repeat(LIMITS.maxDraftSnapshotBytes + 1))).rejects.toMatchObject({ code: "too_large" });

		// Draft storage stays under the node home, never inside a Git repository or its .git directory.
		const repo = join(work.dir, "clean-repo");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const c1 = writeCommit(repo, "clean.md", "clean\n", "init");
		const repoFile = join(repo, "clean.md");
		const before = tree(repo);
		expect(await files.gitLog(repoFile)).toMatchObject({ ok: true, inRepo: true, headCommit: c1 });
		expect((await files.gitShow(repoFile, undefined, undefined, { commit: c1 })).data).toBe("clean\n");
		const draft = await files.draftSnapshot(repoFile, "uncommitted edit\n");
		expect(draft.recorded).toBe(true);
		expect(await files.draftList(repoFile)).toMatchObject({ headCommit: c1, drafts: [{ id: draft.draft!.id }] });
		expect((await files.draftRead(repoFile, draft.draft!.id)).content).toBe("uncommitted edit\n");
		expect(tree(repo)).toEqual(before);
		const status = execFileSync("git", ["--no-optional-locks", "-C", repo, "status", "--porcelain"], { encoding: "utf8" });
		expect(status).toBe("");
		expect(existsSync(join(repo, ".git", "index.lock"))).toBe(false);
		expect(existsSync(home.draftHistoryDir)).toBe(true);
		expect(existsSync(join(repo, "draft-history"))).toBe(false);
	});

	it("fails closed on transient Git errors and timeouts without purging existing drafts", async () => {
		const { files, work } = makeFiles();
		const repo = join(work.dir, "transient-repo");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const c1 = writeCommit(repo, "notes.md", "base\n", "base");
		const file = join(repo, "notes.md");
		const draft = await files.draftSnapshot(file, "kept draft\n", "Keep me", "You");
		expect(draft.recorded).toBe(true);
		expect(draft.headCommit).toBe(c1);

		const originalPath = process.env.PATH ?? "";
		const errorDir = fakeGitDir(work.dir, "fake-git-error", "#!/bin/sh\necho 'fatal: simulated transient git failure' >&2\nexit 128\n");
		await withPath(`${errorDir}${delimiter}${originalPath}`, async () => {
			await expect(files.draftList(file)).rejects.toMatchObject({ code: "io" });
			await expect(files.draftSnapshot(file, "new edit\n")).rejects.toMatchObject({ code: "io" });
			await expect(files.draftRead(file, draft.draft!.id)).rejects.toMatchObject({ code: "io" });
			await expect(files.gitLog(file)).rejects.toMatchObject({ code: "io" });
		});
		expect(await files.draftList(file)).toMatchObject({ headCommit: c1, drafts: [{ id: draft.draft!.id }] });
		expect((await files.draftRead(file, draft.draft!.id)).content).toBe("kept draft\n");

		// A spawn failure (git absent from PATH) also fails closed.
		const missingDir = fakeGitDir(work.dir, "fake-git-missing");
		await withPath(missingDir, async () => {
			await expect(files.draftList(file)).rejects.toMatchObject({ code: "io" });
			await expect(files.gitLog(file)).rejects.toMatchObject({ code: "io" });
		});
		expect((await files.draftRead(file, draft.draft!.id)).content).toBe("kept draft\n");

		// A probe timeout also fails closed and keeps every draft intact.
		const timeoutDir = fakeGitDir(work.dir, "fake-git-timeout", "#!/bin/sh\nexec sleep 10\n");
		await withPath(`${timeoutDir}${delimiter}${originalPath}`, async () => {
			await expect(files.draftList(file)).rejects.toMatchObject({ code: "io" });
		});
		expect(await files.draftList(file)).toMatchObject({ headCommit: c1, drafts: [{ id: draft.draft!.id }] });
		expect((await files.draftRead(file, draft.draft!.id)).content).toBe("kept draft\n");
		const afterRecovery = await files.draftSnapshot(file, "after recovery\n");
		expect(afterRecovery.recorded).toBe(true);
		expect(afterRecovery.headCommit).toBe(c1);
	});

	it("accepts only wire-safe draft snapshots that fit the default 1 MiB frame reply", async () => {
		const { files, work } = makeFiles();
		const repo = join(work.dir, "wire-repo");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const c1 = writeCommit(repo, "notes.md", "base\n", "base");
		const file = join(repo, "notes.md");

		// Near-limit raw text (512 KiB ASCII) stores and reads back within maxInnerJsonForFrame().
		const near = "a".repeat(LIMITS.maxDraftSnapshotBytes);
		const saved = await files.draftSnapshot(file, near, "Near limit", "You");
		expect(saved.recorded).toBe(true);
		expect(saved.headCommit).toBe(c1);
		expect(saved.draft!.size).toBe(near.length);
		const read = await files.draftRead(file, saved.draft!.id);
		expect(read.content).toBe(near);
		const replyBytes = utf8Length(JSON.stringify({ type: "reply", id: "x".repeat(64), result: read }));
		expect(replyBytes).toBeLessThanOrEqual(maxInnerJsonForFrame());

		// A 1 MiB raw snapshot is rejected cleanly and never stored.
		await expect(files.draftSnapshot(file, "x".repeat(1024 * 1024))).rejects.toMatchObject({ code: "too_large" });
		// A 1 MiB file on disk is rejected too.
		const bigFile = join(repo, "big.md");
		writeFileSync(bigFile, "x".repeat(1024 * 1024));
		await expect(files.draftSnapshot(bigFile)).rejects.toMatchObject({ code: "too_large" });
		// Raw size within 512 KiB but JSON-escaping expansion over the producer budget is rejected too.
		const escaped = "\n".repeat(400 * 1024);
		await expect(files.draftSnapshot(file, escaped)).rejects.toMatchObject({ code: "too_large" });
		expect((await files.draftList(file)).drafts.map(draft => draft.id)).toEqual([saved.draft!.id]);
		// Escaping that still fits the serialized budget stores and reads back cleanly.
		const safeEscaped = "\n".repeat(300 * 1024);
		const escapedSaved = await files.draftSnapshot(file, safeEscaped, "Escaped");
		expect(escapedSaved.recorded).toBe(true);
		const escapedRead = await files.draftRead(file, escapedSaved.draft!.id);
		expect(escapedRead.content).toBe(safeEscaped);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "x".repeat(64), result: escapedRead }))).toBeLessThanOrEqual(maxInnerJsonForFrame());
	});

	it("bounds tracked files and zero-byte draft metadata with fixed overhead accounting", async () => {
		const { work } = makeFiles();
		const headOf = async () => ({ kind: "none" as const });
		const storeDir = join(work.dir, "bounded-store");
		const fileLimited = new DraftHistory({ dir: storeDir, headOf, limits: { maxTrackedFiles: 3, maxStoreBytes: 100_000 } });
		const paths = Array.from({ length: 5 }, (_, index) => `/tmp/pika-draft-f${index}`);
		const ids: string[] = [];
		for (const path of paths) {
			const result = await fileLimited.snapshot(path, Buffer.alloc(0), "empty", "You");
			expect(result.recorded).toBe(true);
			expect(result.headCommit).toBeNull();
			ids.push(result.draft!.id);
		}
		const dirs = readdirSync(storeDir, { withFileTypes: true }).filter(entry => entry.isDirectory());
		expect(dirs).toHaveLength(3);
		expect((await fileLimited.list(paths[0]!)).drafts).toEqual([]);
		expect((await fileLimited.list(paths[1]!)).drafts).toEqual([]);
		for (const index of [2, 3, 4]) {
			expect((await fileLimited.list(paths[index]!)).drafts.map(draft => draft.id)).toEqual([ids[index]]);
			expect((await fileLimited.read(paths[index]!, ids[index]!)).content).toBe("");
		}
		for (const dir of dirs) {
			const names = readdirSync(join(storeDir, dir.name));
			expect(names).toHaveLength(2);
			expect(names).toContain("meta.json");
			expect(names.some(name => /^[0-9a-f]{16}\.bin$/.test(name))).toBe(true);
		}

		// Byte cap: zero-byte drafts still cost 1024 per file + 512 per draft, so only the newest two fit in 4096 bytes.
		const byteStore = join(work.dir, "bounded-bytes");
		const byteLimited = new DraftHistory({ dir: byteStore, headOf, limits: { maxTrackedFiles: 100, maxStoreBytes: 4096 } });
		const bytePaths = Array.from({ length: 5 }, (_, index) => `/tmp/pika-draft-b${index}`);
		for (const path of bytePaths) expect((await byteLimited.snapshot(path, Buffer.alloc(0))).recorded).toBe(true);
		const byteDirs = readdirSync(byteStore, { withFileTypes: true }).filter(entry => entry.isDirectory());
		expect(byteDirs).toHaveLength(2);
		for (const index of [0, 1, 2]) expect((await byteLimited.list(bytePaths[index]!)).drafts).toEqual([]);
		for (const index of [3, 4]) expect((await byteLimited.list(bytePaths[index]!)).drafts).toHaveLength(1);
	});

	it("treats git.log pathspecs literally, never as globs", async () => {
		const { files, work } = makeFiles();
		const repo = join(work.dir, "literal-repo");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const filesCommit = writeCommit(repo, "files.ts", "export const v = 1;\n", "files commit");
		const literalPath = join(repo, "[f]iles.ts");
		// `[f]iles.ts` does not exist yet; glob pathspec magic would wrongly match `files.ts`.
		expect(await files.gitLog(literalPath)).toEqual({ ok: true, inRepo: true, headCommit: filesCommit, entries: [] });

		const literalCommit = writeCommit(repo, "[f]iles.ts", "literal\n", "literal commit");
		writeCommit(repo, "files.ts", "export const v = 2;\n", "files second");
		const literalLog = await files.gitLog(literalPath);
		expect(literalLog.entries.map(entry => entry.commit)).toEqual([literalCommit]);
		expect(literalLog.entries.map(entry => entry.subject)).toEqual(["literal commit"]);
		expect(literalLog.entries.map(entry => entry.path)).toEqual(["[f]iles.ts"]);
		const filesLog = await files.gitLog(join(repo, "files.ts"));
		expect(filesLog.entries.map(entry => entry.subject)).toEqual(["files second", "files commit"]);
	});

	it("rejects pathAtCommit injection and symlink/path-policy escapes for gitShow and drafts", async () => {
		const { files, home, work } = makeFiles();
		const repo = join(work.dir, "sec-repo");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const head = writeCommit(repo, "tracked.txt", "base\n", "base");
		const tracked = join(repo, "tracked.txt");
		for (const badPath of ["-n1", "-leading.txt", "a:b", "sub/a:b", "a\0b"]) {
			await expect(files.gitShow(tracked, undefined, undefined, { commit: head, pathAtCommit: badPath })).rejects.toMatchObject({ code: "invalid" });
		}
		// Symlink inside the repo to protected node state is denied; a symlink outside the repo is not_found.
		const protectedFile = join(home.home, "config.json");
		writeFileSync(protectedFile, "{}");
		const leak = join(repo, "leak.txt");
		symlinkSync(protectedFile, leak);
		await expect(files.gitShow(leak, "HEAD")).rejects.toMatchObject({ code: "permission_denied" });
		await expect(files.gitShow(leak, undefined, undefined, { commit: head, pathAtCommit: "tracked.txt" })).rejects.toMatchObject({ code: "permission_denied" });
		await expect(files.gitLog(leak)).rejects.toMatchObject({ code: "permission_denied" });
		const outsideFile = join(work.dir, "outside.txt");
		writeFileSync(outsideFile, "outside\n");
		const outsideLink = join(repo, "outside-link.txt");
		symlinkSync(outsideFile, outsideLink);
		await expect(files.gitShow(outsideLink, "HEAD")).rejects.toMatchObject({ code: "not_found" });

		// Drafts reject symlink targets into the protected node home and `..` traversal into it.
		const plain = join(work.dir, "sec-plain");
		mkdirSync(plain, { recursive: true });
		const plainFile = join(plain, "note.md");
		writeFileSync(plainFile, "note\n");
		const saved = await files.draftSnapshot(plainFile, "draft\n");
		expect(saved.recorded).toBe(true);
		const draftBlob = join(
			home.draftHistoryDir,
			createHash("sha256").update(realpathSync(plainFile), "utf8").digest("hex"),
			`${saved.draft!.id}.bin`,
		);
		expect(existsSync(draftBlob)).toBe(true);
		const homeLink = join(plain, "home-link");
		symlinkSync(home.home, homeLink);
		const blobLink = join(plain, "blob-link");
		symlinkSync(draftBlob, blobLink);
		const traversal = join(plain, "..", "..", basename(home.home), "config.json");
		for (const method of [
			() => files.draftList(homeLink),
			() => files.draftSnapshot(homeLink, "x\n"),
			() => files.draftRead(homeLink, saved.draft!.id),
			() => files.draftList(blobLink),
			() => files.draftSnapshot(blobLink, "x\n"),
			() => files.draftRead(blobLink, saved.draft!.id),
			() => files.draftList(traversal),
			() => files.draftSnapshot(traversal, "x\n"),
			() => files.draftRead(traversal, saved.draft!.id),
		]) {
			await expect(method()).rejects.toMatchObject({ code: "permission_denied" });
		}
		// The original draft remains intact and readable.
		expect((await files.draftRead(plainFile, saved.draft!.id)).content).toBe("draft\n");
	});

	it("keeps English Git diagnostics and UTF-8 filenames under a non-English host locale", async () => {
		const { files, work } = makeFiles();
		const saved = {
			LANG: process.env.LANG,
			LC_ALL: process.env.LC_ALL,
			LC_MESSAGES: process.env.LC_MESSAGES,
			LANGUAGE: process.env.LANGUAGE,
		};
		const restore = () => {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		};
		try {
			process.env.LC_ALL = "zh_CN.UTF-8";
			process.env.LANG = "zh_CN.UTF-8";
			delete process.env.LC_MESSAGES;
			delete process.env.LANGUAGE;

			// Non-Git folder: localized "not a git repository" stderr must still classify as inRepo: false.
			const plain = join(work.dir, "locale-plain");
			mkdirSync(plain, { recursive: true });
			const plainFile = join(plain, "笔记.md");
			writeFileSync(plainFile, "草稿\n");
			expect(await files.gitLog(plainFile)).toEqual({ ok: true, inRepo: false, headCommit: null, entries: [] });

			// Non-Git drafts snapshot/list/read still succeed under the same locale.
			const draft = await files.draftSnapshot(plainFile, "草稿一\n", "第一稿", "我");
			expect(draft.recorded).toBe(true);
			expect(draft.headCommit).toBeNull();
			expect(await files.draftList(plainFile)).toMatchObject({ headCommit: null, drafts: [{ id: draft.draft!.id }] });
			expect((await files.draftRead(plainFile, draft.draft!.id)).content).toBe("草稿一\n");

			// Unborn repository: localized "Needed a single revision" stderr must still classify as headCommit: null.
			const unborn = join(work.dir, "locale-unborn");
			mkdirSync(unborn, { recursive: true });
			git(unborn, "init", "-q", "-b", "main");
			const unbornFile = join(unborn, "笔记.md");
			writeFileSync(unbornFile, "未提交\n");
			expect(await files.gitLog(unbornFile)).toEqual({ ok: true, inRepo: true, headCommit: null, entries: [] });

			// Committed Chinese filename: git.log and fs.gitShow keep exact unescaped UTF-8 paths and content.
			const repo = join(work.dir, "中文仓库");
			mkdirSync(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			const head = writeCommit(repo, "笔记.md", "你好，世界\n", "中文提交");
			const chineseFile = join(repo, "笔记.md");
			const log = await files.gitLog(chineseFile);
			expect(log).toMatchObject({
				ok: true,
				inRepo: true,
				headCommit: head,
				entries: [{ commit: head, subject: "中文提交", path: "笔记.md" }],
			});
			expect(log.entries[0]!.path).toBe("笔记.md");
			expect(await files.gitShow(chineseFile, "HEAD")).toEqual({ encoding: "utf8", data: "你好，世界\n" });
			expect(await files.gitShow(chineseFile, undefined, undefined, { commit: head })).toEqual({ encoding: "utf8", data: "你好，世界\n" });
			expect(await files.gitShow(chineseFile, undefined, undefined, { commit: head, pathAtCommit: "笔记.md" })).toEqual({ encoding: "utf8", data: "你好，世界\n" });
		} finally {
			restore();
		}
	});

	it("advertises file-history over the daemon and serves the new RPCs through the protocol dispatcher", async () => {
		const env = createDaemonTestEnv({ server: null });
		try {
			const connected = env.connectPeer("admin");
			expect(connected.welcome.capabilities).toContain(FILE_HISTORY_CAPABILITY);
			const repo = join(env.workspace.dir, "daemon-repo");
			mkdirSync(repo, { recursive: true });
			git(repo, "init", "-q", "-b", "main");
			const c1 = writeCommit(repo, "doc.md", "one\n", "first");
			const path = join(repo, "doc.md");
			const log = await connected.client.request<Results["git.log"]>("git.log", { path, limit: 10 });
			expect(log).toMatchObject({ ok: true, inRepo: true, headCommit: c1, entries: [{ commit: c1, subject: "first", path: "doc.md" }] });
			const snap = await connected.client.request<Results["fs.draftSnapshot"]>("fs.draftSnapshot", {
				path, content: "two\n", summary: "Edit", actor: "You",
			});
			expect(snap).toMatchObject({ recorded: true, headCommit: c1 });
			const listed = await connected.client.request<Results["fs.draftList"]>("fs.draftList", { path });
			expect(listed.drafts.map(draft => draft.id)).toEqual([snap.draft!.id]);
			const read = await connected.client.request<Results["fs.draftRead"]>("fs.draftRead", { path, draftId: snap.draft!.id });
			expect(read.content).toBe("two\n");
			const shown = await connected.client.request<Results["fs.gitShow"]>("fs.gitShow", { path, commit: c1 });
			expect(shown).toEqual({ encoding: "utf8", data: "one\n" });
			// A snapshot whose serialized draftRead reply would exceed the wire budget fails closed and is not stored.
			const tooLarge = await connected.client.requestError("fs.draftSnapshot", { path, content: "\n".repeat(400 * 1024) });
			expect(tooLarge.code).toBe("too_large");
			expect((await connected.client.request<Results["fs.draftList"]>("fs.draftList", { path })).drafts.map(draft => draft.id)).toEqual([snap.draft!.id]);
			// Protocol boundary rejects malformed cursors, SHAs, limits, and draft ids.
			for (const [type, params] of [
				["git.log", { path, cursor: "bad" }],
				["git.log", { path, limit: 201 }],
				["fs.gitShow", { path, commit: "--exec=evil" }],
				["fs.gitShow", { path, commit: "abc1234", pathAtCommit: "../escape" }],
				["fs.draftRead", { path, draftId: "not-hex" }],
			] as Array<[string, object]>) {
				const error = await connected.client.requestError(type, params);
				expect(error.code, `${type} ${JSON.stringify(params)}`).toBe("invalid");
			}
		} finally {
			await env.cleanup();
		}
	});
});
