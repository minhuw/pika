/** Git operations for Review. Never use an index, stash, branch or checkout of the owner's as scratch space. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import fs, { lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { NO_HOOKS, withoutNamedHooks } from "@pika/agent-modules/shared/quiet-git";
import { LIMITS, type FileProposal } from "@pika/protocol/protocol";
import { execGit, gitEnv, inside } from "./checkouts.ts";
import { isForbiddenConfigPath, isSafeRelPath } from "./latex/folder.ts";
import { NodeError } from "./errors.ts";
import { imageLimit, imageNames, readImage, totalLimit } from "./review-images.ts";
import { assertAllowedNodePath, resolveRealPathForPolicy, type PathPolicyOptions } from "./store.ts";

export interface Checkout {
	root: string;
	common: string;
	/** A detached HEAD has no branch to follow; pin its commit instead. */
	branch: string;
}

/** Kept only in the node home. Never accept a tree path or a deletion receipt from a request or from the checkout. */
export interface Copy extends Omit<FileProposal, "state" | "issue">, Checkout {
	path: string;
	admin: string;
	identity: string;
	/** Absent on legacy receipts. A missing HEAD is never evidence that a tree is disposable. */
	head?: string;
	/** Commits Review itself checked out can disappear from the owner's refs after an amend. */
	priorHeads?: string[];
	pendingPictures?: { baseHash: string; copyHash: string; textHash: string; files: Record<string, string> };
	sparse?: string;
	installed?: Record<string, string>;
	phase?: "creating" | "removing";
}

const invocation = async (cwd: string, args: string[]) => {
	const flags = ["--no-optional-locks", ...NO_HOOKS, "-c", "worktree.useRelativePaths=false", "-C", cwd];
	if (args[0] === "worktree" && args[1] === "remove") flags.push(`--git-dir=${cwd}`);
	let env: NodeJS.ProcessEnv = { ...gitEnv(), GIT_LFS_SKIP_SMUDGE: "1" };
	if (args[0] !== "rev-parse") {
		const config = await execGit(
			[...flags, "config", "-z", "--name-only", "--get-regexp", "^hook\\..+\\.command$|^filter\\..+\\.(smudge|clean|process|required)$"],
			{ env },
		);
		if (config.code !== 0 && config.code !== 1) throw new NodeError("io", "Could not check the Git hooks and filters.");
		const keys = config.stdout.toString().split("\0");
		env = withoutNamedHooks(env, keys);
		for (const key of new Set(keys)) {
			if (key.startsWith("filter.")) flags.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
		}
	}
	return { command: [...flags, ...args], env };
};
export const reviewGit = async (cwd: string, ...args: string[]) => {
	const { command, env } = await invocation(cwd, args);
	const result = await execGit(command, { timeout: 60_000, env });
	if (result.code !== 0) throw new NodeError("io", result.stderr.toString().trim() || "Git did not finish.");
	return result.stdout.toString().replace(/\n$/, "");
};
const git = reviewGit;

// git status --ignored can exceed execFile's entire buffer for a single npm install.
// Read NUL-delimited records with backpressure. Never mistake truncated output for an empty inventory.
async function* records(cwd: string, ...args: string[]) {
	const { command, env } = await invocation(cwd, args);
	const child = spawn("git", command, { env, timeout: 60_000, stdio: ["ignore", "pipe", "ignore"] });
	const done = once(child, "close").catch(() => [null]);
	let tail = "";
	try {
		for await (const data of child.stdout.setEncoding("utf8")) {
			const lines = (tail + data).split("\0");
			tail = lines.pop()!;
			for (const entry of lines) yield entry;
		}
		if (tail || (await done)[0] !== 0) throw new NodeError("io", "Could not finish checking the Review copy.");
	} finally {
		if (child.exitCode === null) child.kill();
	}
}

export function reviewWorktreeParent(common: string): string {
	return join(common, "pika", "worktrees", "review");
}

export function legacyReviewWorktreeParent(common: string): string {
	return join(common, "pika", "review");
}

export function isReviewWorktreeFolder(common: string, id: string, folder: string): boolean {
	return folder === join(reviewWorktreeParent(common), id) || folder === join(legacyReviewWorktreeParent(common), id);
}

export function isReviewWorktreeTree(common: string, id: string, tree: string): boolean {
	return tree === join(reviewWorktreeParent(common), id, "tree") || tree === join(legacyReviewWorktreeParent(common), id, "tree");
}

export function userWorktreeParent(common: string): string {
	return join(common, "pika", "worktrees", "user");
}

/**
 * True iff `root` is a direct `<common>/pika/worktrees/user/<slug>` child — the canonical
 * interactive user-worktree location created by `worktree.create`. Such a root legitimately sits
 * inside `<commonDir>` (its `.git` admin lives there too), so Review must not reject it for being
 * "inside `.git`"; every other path under `<commonDir>` (objects, refs, config, admin dirs) stays denied.
 */
export function isUserWorktreeRoot(common: string, root: string): boolean {
	return dirname(root) === userWorktreeParent(common);
}

export async function checkout(path: string, policy: PathPolicyOptions): Promise<Checkout> {
	assertAllowedNodePath(path, policy);
	const pathInfo = await lstat(path).catch(() => undefined);
	const dir = pathInfo?.isDirectory() ? path : dirname(path);
	const info = await git(dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--symbolic-full-name", "HEAD").catch(() => {
		throw new NodeError("unsupported", "Review needs a Git checkout with a commit.");
	});
	const [top, gitDir, ref, extra] = info.split("\n");
	if (!top || !gitDir || !ref || extra !== undefined) throw new NodeError("unsupported", "Could not identify the Git checkout.");
	const root = await realpath(top);
	const common = await realpath(gitDir);
	assertAllowedNodePath(common, policy);
	const rel = relative(root, path);
	const hasGitSegment = rel !== "" && rel.split("/").some((segment) => segment === ".git");
	// A verified `<common>/pika/worktrees/user/<slug>` worktree root is itself inside `<common>`
	// by construction: exempt exactly that root (and paths inside it, which the `hasGitSegment`
	// check below still guards) instead of rejecting every new in-repo user worktree. An exempt
	// `<common>/pika/worktrees/review/<id>` tree is rejected explicitly below either way.
	const isPikaUserWorktree = isUserWorktreeRoot(common, root);
	if (
		!inside(path, root) ||
		(inside(path, common) && !isPikaUserWorktree) ||
		inside(root, reviewWorktreeParent(common)) ||
		inside(root, legacyReviewWorktreeParent(common)) ||
		hasGitSegment
	) {
		throw new NodeError("unsupported", "Choose a document in the original checkout.");
	}
	return { root, common, branch: ref === "HEAD" ? await git(dir, "rev-parse", "HEAD") : ref };
}

export function sameCheckout(a: Checkout, b: Checkout): boolean {
	return a.root === b.root && a.common === b.common && a.branch === b.branch;
}

/** A rename is not a switch. Require the actual rename in the new branch's log.
 * A detached commit changes the id stored as the branch. Do not follow a checkout
 * to some other commit, even if the two commits have identical trees. */
export async function continuedCheckout(from: Checkout, to: Checkout) {
	if (sameCheckout(from, to)) return true;
	if (from.root !== to.root || from.common !== to.common) return false;
	if (from.branch.startsWith("refs/heads/") && to.branch.startsWith("refs/heads/")) {
		if (await git(to.root, "for-each-ref", "--format=%(refname)", from.branch)) return false;
		const log = await git(to.root, "reflog", "show", "--format=%gs", to.branch);
		return log.split("\n").some((line) => line === `Branch: renamed ${from.branch} to ${to.branch}`);
	}
	if (!/^[a-f0-9]{40,64}$/.test(from.branch) || !/^[a-f0-9]{40,64}$/.test(to.branch)) return false;
	const entries = await git(to.root, "reflog", "show", "--format=%H%x09%gs", "HEAD");
	for (const line of entries.split("\n")) {
		if (line.startsWith(from.branch + "\t")) return true;
		if (!/^[a-f0-9]+\tcommit(?: \([^)]+\))?: /.test(line)) return false;
	}
	return false;
}

export function checkText(data: Buffer): Buffer {
	if (data.length > LIMITS.maxReadBytes) throw new NodeError("too_large", "Review supports documents up to 512 KiB.");
	if (!isUtf8(data) || data.includes(0)) throw new NodeError("invalid", "Review needs UTF-8 text.");
	return data;
}

export async function readText(path: string): Promise<Buffer> {
	const info = await lstat(path);
	if (!info.isFile() || (await realpath(path)) !== path) throw new NodeError("conflict", "The file or its real path changed.");
	if (info.size > LIMITS.maxReadBytes) throw new NodeError("too_large", "Review supports documents up to 512 KiB.");
	return checkText(await readFile(path));
}

export async function treeIdentity(path: string): Promise<string> {
	const info = await lstat(path, { bigint: true });
	if (!info.isDirectory() || (await realpath(path)) !== path) throw new NodeError("conflict", "Review directory changed.");
	return `${info.ino}:${info.birthtimeNs}`;
}
const identity = treeIdentity;

/** A different checkout installed at a familiar path must never be removed, even after a daemon restart. */
export async function verifyCopy(copy: Copy): Promise<string> {
	const { tree, common, id } = copy;
	const expectedBase = join(dirname(tree), copy.kind === "folder" ? "bases" : "base");
	if (
		!isReviewWorktreeTree(common, id, tree) ||
		!/^[a-f0-9-]{36}$/.test(id) ||
		copy.basePath !== expectedBase ||
		!inside(copy.path, copy.root) ||
		copy.copyPath !== join(tree, relative(copy.root, copy.path)) ||
		(await identity(tree)) !== copy.identity.split(":").slice(-2).join(":")
	) {
		throw new NodeError("conflict", "The Review worktree changed. It has been left in place.");
	}
	// A kill during add may have preceded the receipt for the Git admin directory. Verify both links.
	const admin = await git(tree, "rev-parse", "--absolute-git-dir");
	if (
		(admin !== copy.admin && !(copy.phase === "creating" && !copy.admin)) ||
		dirname(admin) !== join(common, "worktrees") ||
		(await realpath(admin)) !== admin ||
		resolve(admin, (await readFile(join(admin, "gitdir"), "utf8")).trimEnd()) !== join(tree, ".git")
	) {
		throw new NodeError("conflict", "The Review worktree changed. It has been left in place.");
	}
	return admin;
}

export const FOLDER_BUILD_OUTPUT_RE = /\.(?:aux|log|out|blg|toc|lof|lot|fls|fdb_latexmk|synctex\.gz|pdfsync|dvi|xdv)$/i;
export const FOLDER_BINARY_EXT_RE =
	/\.(?:pdf|png|jpe?g|gif|webp|avif|ico|bmp|tiff|ttf|otf|woff2?|eot|mp3|mp4|webm|ogg|wav|zip|tar|gz|bin|wasm)$/i;

export async function fileFingerprint(path: string) {
	const info = await lstat(path);
	if (!info.isFile() || info.size > imageLimit || (await realpath(path)) !== path) return;
	return `${info.mode}:${createHash("sha256")
		.update(await readFile(path))
		.digest("hex")}`;
}
const fingerprint = fileFingerprint;

/**
 * True ONLY when a status entry inside a folder copy's `copyPath` is a reviewable UTF-8 text file
 * (<= 512 KiB, regular non-symlink file, non-binary, non-config, non-ignored, unstaged) handled by `scanFolderDiff`.
 * Every other change (figures, binaries, >512 KiB files, `.latexmkrc`, nested repos, symlinks) stays in `otherFiles`.
 */
async function isReviewableFolderStatusEntry(copy: Copy, name: string, line: string, folderRel: string): Promise<boolean> {
	let rel: string;
	if (folderRel === "") {
		rel = name;
	} else if (name.startsWith(folderRel + "/")) {
		rel = name.slice(folderRel.length + 1);
	} else {
		return false;
	}
	if (!rel || rel.endsWith("/")) return false;
	if (!isSafeRelPath(rel) || isForbiddenConfigPath(rel)) return false;
	if (rel.split("/").some((segment) => segment.toLowerCase() === "node_modules")) return false;
	if (FOLDER_BUILD_OUTPUT_RE.test(rel) || FOLDER_BINARY_EXT_RE.test(rel)) return false;
	if (line.startsWith("!!")) return false;
	const untracked = line.startsWith("??");
	if (!untracked && line[0] !== " ") return false;
	// Files staged into `copy.installed` (e.g. git-ignored `.svg` or oversized files) are never reviewable text diffs.
	const staged = copy.installed?.[name];
	if (staged && staged !== "DELETED") return false;

	const abs = join(copy.copyPath, rel);
	let info;
	try {
		info = await lstat(abs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			// Tracked text deletion handled by `scanFolderDiff` only if `bases/<rel>` exists.
			return exists(join(copy.basePath, rel));
		}
		return false;
	}
	if (!info.isFile() || info.size > LIMITS.maxReadBytes) return false;
	if ((await realpath(abs).catch(() => "")) !== abs) return false;
	const data = await readFile(abs).catch(() => undefined);
	return data !== undefined && isUtf8(data) && !data.includes(0);
}

export async function sparseState(tree: string) {
	const skipped = createHash("sha256");
	for await (const line of records(tree, "ls-files", "-t", "-z")) if (line.startsWith("S ")) skipped.update(line).update("\0");
	return skipped.digest("hex");
}

// A clean checkout can still own the last reference to a detached commit.
// Only this worktree's HEAD log matters. Keep it if any entry has no other ref.
async function orphanedHead({ tree, priorHeads }: Copy, current: string) {
	const heads = new Set((await git(tree, "reflog", "show", "--format=%H", "HEAD")).split("\n"));
	heads.delete("");
	if (!heads.size) return true; // Without a log, even a reset to our original HEAD proves nothing.
	heads.delete(current);
	for (const head of priorHeads ?? []) heads.delete(head);
	const ids = [...heads];
	for (let i = 0; i < ids.length; i += 128) {
		if (await git(tree, "rev-list", "--max-count=1", ...ids.slice(i, i + 128), "--not", "--all")) return true;
	}
	return false;
}

// The scratch module writes these two files on startup, even when the
// agent never uses scratch. Only its exact empty sweep is housekeeping.
async function emptyScratch(tree: string, name: string) {
	if (name !== ".pi/scratch/.gitignore" && name !== ".pi/scratch/.registry.json") return false;
	const text = await readText(join(tree, name)).then(
		(b) => b.toString(),
		() => "",
	);
	if (name.endsWith(".gitignore")) return text === "*\n";
	try {
		const lastSweepAt = new Date(JSON.parse(text).lastSweepAt).toISOString();
		return text === JSON.stringify({ lastSweepAt, scratch: [] }, null, 2) + "\n";
	} catch {
		return false;
	}
}

export async function inventory(copy: Copy) {
	const current = await git(copy.tree, "rev-parse", "--verify", "HEAD");
	const headChanged =
		current !== copy.head || (await git(copy.tree, "rev-parse", "--symbolic-full-name", "HEAD")) !== "HEAD" || (await orphanedHead(copy, current));
	const document = relative(copy.root, copy.path);
	const isFolder = copy.kind === "folder";
	const inReviewedFolder = (name: string) => isFolder && (document === "" || name === document || name.startsWith(document + "/"));
	const extras = new Set<string>();
	const images = isFolder
		? new Set<string>()
		: imageNames(
				copy.root,
				copy.path,
				await readText(copy.copyPath).then(
					(b) => b.toString(),
					() => "",
				),
			);
	const changedImages = new Set<string>();
	let omitted = 0;
	function extra(name: string) {
		if (extras.has(name)) return;
		if (images.has(name)) changedImages.add(name);
		if (extras.size < 100) extras.add(name);
		else omitted++;
	}
	if (current !== copy.head && copy.head) {
		for await (const name of records(copy.tree, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", copy.head, current, "--"))
			if (name && name !== document && !inReviewedFolder(name)) extra(name);
	}
	const skipped = createHash("sha256");
	let firstSparse: string | undefined;
	const folders = new Set(["."]);
	for await (const entry of records(copy.tree, "ls-files", "--stage", "-v", "-z")) {
		const name = entry.slice(entry.indexOf("\t") + 1);
		// Git ignores .git inside a directory it already tracks. A new repository
		// there can have its own history even if all its working files match.
		for (let dir = dirname(name); !folders.has(dir); dir = dirname(dir)) {
			folders.add(dir);
			if (await exists(join(copy.tree, dir, ".git"))) extra(dir + "/.git");
		}
		if (/^[a-z] /.test(entry)) extra(name);
		if (entry.startsWith("S ")) {
			firstSparse ??= name;
			skipped.update("S " + name).update("\0");
			if (name !== document && !inReviewedFolder(name) && (await exists(join(copy.tree, name)))) extra(name);
		}
		// Git status treats even a non-empty, uninitialised gitlink as clean.
		if (entry.slice(2).startsWith("160000 ")) {
			const dir = join(copy.tree, name);
			if ((await exists(dir)) && (await readdir(dir)).length) extra(name);
		}
	}
	if (firstSparse && skipped.digest("hex") !== copy.sparse) extra(firstSparse);
	for await (const line of records(
		copy.tree,
		"status",
		"--porcelain=v1",
		"-z",
		"--no-renames",
		"--untracked-files=all",
		"--ignored",
		"--ignore-submodules=none",
	)) {
		const name = line.slice(3);
		const untracked = line.startsWith("??") || line.startsWith("!!");
		if (isFolder) {
			if (untracked && name.startsWith(".pi/scratch/") && (await emptyScratch(copy.tree, name))) continue;
			const installed = copy.installed?.[name];
			if (installed === "DELETED" && line[0] === " " && line[1] === "D" && !(await exists(join(copy.tree, name)))) continue;
			if (installed && (line[0] === " " || untracked) && installed === (await fingerprint(join(copy.tree, name)).catch(() => undefined))) continue;
			if (await isReviewableFolderStatusEntry(copy, name, line, document)) continue;
			extra(name);
			continue;
		}
		if (name === document) {
			if (!untracked && line[0] !== " ") {
				const index = await git(copy.tree, "rev-parse", "--verify", ":" + document).catch(() => undefined);
				const work = await git(copy.tree, "hash-object", "--no-filters", "--", document).catch(() => undefined);
				if (!index || index !== work) extra(name);
			}
			continue;
		}
		if (untracked && name.startsWith(".pi/scratch/") && (await emptyScratch(copy.tree, name))) continue;
		const installed = copy.installed?.[name];
		if (installed && (line[0] === " " || untracked) && installed === (await fingerprint(join(copy.tree, name)).catch(() => undefined))) continue;
		extra(name);
	}
	return { otherFiles: [...extras], otherFileCount: extras.size + omitted, changedImages: [...changedImages], headChanged };
}

export async function exists(path: string) {
	return lstat(path).then(
		() => true,
		(e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
			return false;
		},
	);
}

async function finishRemoval(copy: Copy) {
	const folder = dirname(copy.tree);
	const expectedBase = join(folder, copy.kind === "folder" ? "bases" : "base");
	if (
		resolveRealPathForPolicy(folder) !== folder ||
		!isReviewWorktreeFolder(copy.common, copy.id, folder) ||
		!/^[a-f0-9-]{36}$/.test(copy.id) ||
		copy.basePath !== expectedBase
	) {
		throw new NodeError("conflict", "The Review folder changed.");
	}
	if (copy.kind === "folder") {
		const baseInfo = await lstat(copy.basePath).catch((e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
			return undefined;
		});
		if (baseInfo?.isDirectory()) {
			await rm(copy.basePath, { recursive: true, force: true });
		}
	} else {
		await unlink(copy.basePath).catch((e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
		});
	}
	// A failed atomic write may have left a scratch file. Never recursively remove an unknown entry.
	await rmdir(folder).catch((e: NodeJS.ErrnoException) => {
		if (e.code !== "ENOENT" && e.code !== "ENOTEMPTY") throw e;
	});
}

export async function interruptedRemoval(copy: Copy) {
	if (!copy.phase || !(await exists(copy.common))) return false;
	if (await exists(copy.tree)) {
		// Crash after mkdir but before add. Only rmdir an empty, known Review directory.
		if (copy.phase !== "creating" || (await exists(join(copy.tree, ".git")))) return false;
		if (
			!isReviewWorktreeTree(copy.common, copy.id, copy.tree) ||
			!/^[a-f0-9-]{36}$/.test(copy.id) ||
			(await realpath(copy.tree)) !== copy.tree ||
			(copy.identity && copy.identity !== (await identity(copy.tree)))
		)
			return false;
		await rmdir(copy.tree);
	}
	if (copy.admin && (await exists(copy.admin))) {
		// Git deleted the working files but did not unregister the tree. Never prune unrelated worktrees.
		if (
			copy.phase !== "removing" ||
			dirname(copy.admin) !== join(copy.common, "worktrees") ||
			!isReviewWorktreeTree(copy.common, copy.id, copy.tree) ||
			!/^[a-f0-9-]{36}$/.test(copy.id) ||
			(await realpath(copy.admin)) !== copy.admin ||
			resolve(copy.admin, (await readFile(join(copy.admin, "gitdir"), "utf8")).trimEnd()) !== join(copy.tree, ".git")
		)
			return false;
		await git(copy.common, "worktree", "remove", "--force", "--", copy.tree);
	}
	await finishRemoval(copy);
	return true;
}

export async function removeCopy(
	copy: Copy,
	settled: Buffer | undefined,
	removing: (admin: string) => boolean,
	discard = false,
	verifyFolderSettled?: () => Promise<boolean>,
) {
	const admin = await verifyCopy(copy);
	if (await exists(join(admin, "locked"))) return false;
	// A removal receipt records intent, not a permanent licence to remove the tree.
	// An interrupted Git may have removed the document already. A surviving document
	// has to match its base, and any new work needs a fresh decision, even after Discard.
	if (!discard && copy.phase !== "creating") {
		const { otherFileCount, headChanged } = await inventory(copy);
		if (headChanged || otherFileCount) return false;
		if (copy.phase !== "removing" || (await exists(copy.copyPath))) {
			if (copy.kind === "folder") {
				if (verifyFolderSettled && !(await verifyFolderSettled())) {
					throw new NodeError("conflict", "The proposal changed during cleanup. The copy was kept.");
				}
			} else {
				const expected = settled ?? (await readText(copy.basePath));
				if (!(await readText(copy.copyPath)).equals(expected)) {
					throw new NodeError("conflict", "The proposal changed during cleanup. The copy was kept.");
				}
			}
		}
	}
	if (
		admin !== (await verifyCopy(copy)) ||
		(await git(copy.tree, "rev-parse", "--symbolic-full-name", "HEAD")) !== "HEAD" ||
		(!discard && (await git(copy.tree, "rev-parse", "--verify", "HEAD")) !== copy.head) ||
		!removing(admin)
	)
		return false;
	await git(copy.common, "worktree", "remove", "--force", "--", copy.tree);
	await finishRemoval(copy);
	return true;
}

/** A resident conversation keeps its directory. Its private document and pictures
 * can be dirty relative to HEAD even when the owner has all of them. */
export async function followBranch(copy: Copy, repo: Checkout, disk: Buffer, policy: PathPolicyOptions, requireIdle: () => void) {
	const head = await git(repo.root, "rev-parse", "--verify", "HEAD");
	await verifyCopy(copy);
	const { headChanged, otherFileCount } = await inventory(copy);
	const refuse = () => new NodeError("conflict", "The branch changed and the copy has other work. Return to the original branch.");
	if (headChanged || otherFileCount || !(await readText(copy.copyPath)).equals(await readText(copy.basePath))) throw refuse();
	for (const [name, expected] of Object.entries(copy.installed ?? {})) {
		const path = join(copy.tree, name);
		if (!inside(path, copy.tree) || name.split("/").includes(".git") || path === copy.copyPath) throw refuse();
		if (!(await exists(path))) continue;
		if ((await fingerprint(path)) !== expected) throw refuse();
		requireIdle();
		await unlink(path);
	}
	// Even equal commits may need a tracked image restored after removing
	// the private version that was installed for the previous document.
	requireIdle();
	await git(copy.tree, "switch", "--no-overwrite-ignore", "--discard-changes", "--detach", head);
	const subpath = relative(copy.root, copy.path);
	await put(copy.tree, subpath, disk, (await stat(copy.path)).mode & 0o777);
	const installed = await copyImages(copy.tree, copy.root, copy.path, disk.toString(), policy);
	const priorHeads = new Set(copy.priorHeads);
	if (copy.head) priorHeads.add(copy.head);
	return { ...copy, head, priorHeads: [...priorHeads], installed, branch: repo.branch, sparse: await sparseState(copy.tree) };
}

export async function putInTree(tree: string, subpath: string, data: Buffer, mode: number) {
	const dest = join(tree, subpath);
	if (!inside(dest, tree) || subpath.split("/").includes(".git") || resolveRealPathForPolicy(dirname(dest)) !== dirname(dest)) {
		throw new NodeError("conflict", "A directory in the copy is a symbolic link.");
	}
	await mkdir(dirname(dest), { recursive: true });
	// Replace a tracked symlink itself, never write through the version checked out from HEAD.
	const tmp = join(dirname(dest), `.pika-${randomUUID()}`);
	try {
		await writeFile(tmp, data, { flag: "wx", mode });
		await rename(tmp, dest);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}
const put = putInTree;

/** Markdown is a single document. Bring its local images, including ignored ones, never wholesale ignored directories. */
async function copyImages(tree: string, root: string, path: string, text: string, policy: PathPolicyOptions) {
	const installed: Record<string, string> = Object.create(null);
	let remaining = totalLimit;
	for (const name of imageNames(root, path, text)) {
		try {
			const source = join(root, name);
			const data = await readImage(source, remaining, policy);
			await put(tree, name, data, (await stat(source)).mode & 0o777);
			remaining -= data.length;
			installed[name] = (await fingerprint(join(tree, name)))!;
		} catch {
			// A missing, unreadable or oversized picture must not make the document uneditable.
		}
	}
	return installed;
}

export async function checkFreeSpaceForTree(repo: Checkout, head: string, extraBytes: bigint) {
	const { bsize, bavail } = await fs.statfs(repo.common, { bigint: true });
	const available = bsize * bavail;
	const keep = 2n * 1024n ** 3n;
	const blocks = (bytes: bigint) => ((bytes + bsize - 1n) / bsize) * bsize;
	let size = blocks(extraBytes);
	// Asking ls-tree for blob sizes in a partial clone can download every
	// omitted file. Estimate those checkouts from materialised index entries.
	const config = await git(repo.root, "config", "--name-only", "--list");
	if (/^(?:extensions\.partialclone|remote\..+\.promisor)$/im.test(config)) {
		for await (const record of records(repo.root, "ls-files", "-t", "-z")) {
			if (record.startsWith("S ")) continue;
			const file = join(repo.root, record.slice(2));
			const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (info) size += blocks(BigInt(info.size));
		}
	} else {
		for await (const record of records(repo.root, "ls-tree", "-r", "-l", "-z", head)) {
			const value = record.slice(0, record.indexOf("\t")).trimEnd().split(/\s+/).at(-1);
			if (value && value !== "-") size += blocks(BigInt(value));
		}
	}
	if (available < keep + size) {
		const mib = (n: bigint) => (n + 1048575n) / 1048576n;
		throw new NodeError("io", `Only ${available / 1048576n} MiB free. This checkout needs about ${mib(size)} MiB plus 2 GiB of free space.`);
	}
}
async function checkFreeSpace(repo: Checkout, head: string, path: string, document: Buffer, policy: PathPolicyOptions) {
	const { bsize, bavail } = await fs.statfs(repo.common, { bigint: true });
	const available = bsize * bavail;
	const keep = 2n * 1024n ** 3n;
	const blocks = (bytes: bigint) => ((bytes + bsize - 1n) / bsize) * bsize;
	let size = 2n * blocks(BigInt(document.length));
	// Asking ls-tree for blob sizes in a partial clone can download every
	// omitted file. Estimate those checkouts from materialised index entries.
	const config = await git(repo.root, "config", "--name-only", "--list");
	if (/^(?:extensions\.partialclone|remote\..+\.promisor)$/im.test(config)) {
		for await (const record of records(repo.root, "ls-files", "-t", "-z")) {
			if (record.startsWith("S ")) continue;
			const file = join(repo.root, record.slice(2));
			const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (info) size += blocks(BigInt(info.size));
		}
	} else {
		for await (const record of records(repo.root, "ls-tree", "-r", "-l", "-z", head)) {
			const value = record.slice(0, record.indexOf("\t")).trimEnd().split(/\s+/).at(-1);
			if (value && value !== "-") size += blocks(BigInt(value));
		}
	}
	// Local pictures can be untracked or ignored. Include the extra bytes
	// needed to stage them privately, with the same limits as copyImages.
	let remaining = totalLimit;
	for (const name of imageNames(repo.root, path, document.toString())) {
		const source = join(repo.root, name);
		try {
			assertAllowedNodePath(source, policy);
			if (resolveRealPathForPolicy(source) !== source) continue;
			const info = await lstat(source);
			if (!info.isFile() || info.size > imageLimit || info.size > remaining) continue;
			remaining -= info.size;
			size += blocks(BigInt(info.size));
		} catch {
			// An inaccessible picture is left out of the copy.
		}
	}
	if (available < keep + size) {
		const mib = (n: bigint) => (n + 1048575n) / 1048576n;
		throw new NodeError("io", `Only ${available / 1048576n} MiB free. This checkout needs about ${mib(size)} MiB plus 2 GiB of free space.`);
	}
}

export async function makeCopy(
	path: string,
	repo: Checkout,
	author: Pick<FileProposal, "agentId" | "sessionId" | "turnId" | "name">,
	policy: PathPolicyOptions,
	record: (copy: Copy) => void,
): Promise<Copy> {
	const data = await readText(path);
	const id = randomUUID();
	const parent = reviewWorktreeParent(repo.common);
	const folder = join(parent, id);
	const tree = join(folder, "tree");
	const basePath = join(folder, "base");
	const copyPath = join(tree, relative(repo.root, path));
	if (Buffer.byteLength(copyPath) > LIMITS.maxPathBytes) throw new NodeError("too_large", "The path of the Review copy is too long.");
	if (resolveRealPathForPolicy(parent) !== parent) throw new NodeError("conflict", "Review storage moved.");
	const now = Date.now();
	const head = await git(repo.root, "rev-parse", "--verify", "HEAD");
	await checkFreeSpace(repo, head, path, data, policy);
	const copy: Copy = {
		...repo,
		...author,
		id,
		path,
		tree,
		basePath,
		copyPath,
		head,
		phase: "creating",
		identity: "",
		admin: "",
		createdAt: now,
		updatedAt: now,
	};
	record(copy);
	await mkdir(parent, { recursive: true, mode: 0o700 });
	await mkdir(folder, { mode: 0o700 });
	await writeFile(basePath, data, { flag: "wx", mode: 0o600 });
	await mkdir(tree, { mode: 0o700 });
	const prepared = { ...copy, identity: await identity(tree) };
	record(prepared);
	await git(repo.root, "worktree", "add", "--detach", "--", tree, head);
	const admin = await verifyCopy(prepared);
	await put(tree, relative(repo.root, path), data, (await stat(path)).mode & 0o777);
	const installed = await copyImages(tree, repo.root, path, data.toString(), policy);
	const sparse = await sparseState(tree);
	record({ ...prepared, admin, installed, sparse });
	if (!sameCheckout(repo, await checkout(path, policy)) || !(await readText(path)).equals(data)) {
		throw new NodeError("conflict", "The document or branch changed while preparing Review. Try again.");
	}
	return { ...prepared, admin, installed, sparse, phase: undefined };
}
