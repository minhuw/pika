/**
 * Folder Review (`kind: "folder"`) for LaTeX, Typst, and web folders inside a Git checkout:
 * detached worktree creation, base snapshots (`bases/`), multi-file diffing, per-file CAS accept/reject
 * (modified, added, deleted), turn-start per-file 3-way rebase, and bounded subdirectory watching.
 */
import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { constants, watch, type FSWatcher } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rm, rmdir, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
	fromBase64Url,
	LATEX_LIMITS,
	LIMITS,
	REVIEW_ABSENT_HASH,
	type FileProposal,
	type FileProposalFile,
	type FileReview,
	type Requests,
} from "@pika/protocol/protocol";
import { localImageLinks } from "../../docs-text/src/local-images.ts";
import { applyChanges, conflictsIn, editState, holds, hunks, merge, pick } from "../../docs-text/src/merge.ts";
import { execGit } from "./checkouts.ts";
import { asNodeError, NodeError } from "./errors.ts";
import type { Files } from "./files.ts";
import { isForbiddenConfigPath, isSafeRelPath } from "./latex/folder.ts";
import { imageLimit, readImage, totalLimit } from "./review-images.ts";
import {
	checkFreeSpaceForTree,
	checkout,
	checkText,
	exists,
	fileFingerprint,
	FOLDER_BINARY_EXT_RE,
	FOLDER_BUILD_OUTPUT_RE,
	inventory,
	putInTree,
	readText,
	reviewGit,
	reviewWorktreeParent,
	sameCheckout,
	sparseState,
	treeIdentity,
	verifyCopy,
	type Checkout,
	type Copy,
} from "./review-worktree.ts";
import { assertAllowedNodePath, isDeniedNodePath, resolveRealPathForPolicy, type PathPolicyOptions } from "./store.ts";

export const ABSENT_HASH = REVIEW_ABSENT_HASH;

const BUILD_OUTPUT_RE = FOLDER_BUILD_OUTPUT_RE;
const BINARY_EXT_RE = FOLDER_BINARY_EXT_RE;
const IGNORED_FIGURE_RE =
	/\.(?:pdf|png|jpe?g|gif|webp|avif|ico|svg|woff2?|ttf|otf|mp3|mp4|webm)$/i;
const LATEX_GRAPHIC_EXTS = ["", ".pdf", ".png", ".jpg", ".jpeg"] as const;
const WALK_SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_FOLDER_WATCHERS = 16;
const MAX_WALK_DIRS = 5_000;
const MAX_WALK_FILES = 5_000;
export const FOLDER_LIMIT_ERROR = `Review supports folders up to ${LATEX_LIMITS.files} files.`;

const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const plain = (bytes: Buffer) =>
	bytes
		.toString()
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n");

const isStrictlyInside = (target: string, root: string): boolean => {
	const prefix = root.endsWith(sep) ? root : root + sep;
	return target !== root && target.startsWith(prefix);
};

function isSkippedReviewRel(rel: string): boolean {
	if (!isSafeRelPath(rel) || isForbiddenConfigPath(rel)) return true;
	const segments = rel.split("/");
	if (segments.some((segment) => WALK_SKIP_DIRS.has(segment.toLowerCase()))) return true;
	return BUILD_OUTPUT_RE.test(rel);
}

function isReviewableText(rel: string, data: Buffer): boolean {
	if (BINARY_EXT_RE.test(rel)) return false;
	return data.length <= LIMITS.maxReadBytes && isUtf8(data) && !data.includes(0);
}

async function readCapped(handle: FileHandle, sizeHint: number, maxBytes: number): Promise<Buffer | undefined> {
	if (sizeHint > maxBytes) return undefined;
	const chunks: Buffer[] = [];
	let total = 0;
	const chunkSize = Math.min(Math.max(sizeHint, 4_096), 256 * 1024);
	for (;;) {
		const buf = Buffer.allocUnsafe(Math.min(chunkSize, maxBytes - total + 1));
		const { bytesRead } = await handle.read(buf, 0, buf.length, null);
		if (bytesRead === 0) break;
		total += bytesRead;
		if (total > maxBytes) return undefined;
		chunks.push(buf.subarray(0, bytesRead));
	}
	return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

async function readRegularInside(
	root: string,
	rel: string,
	maxBytes: number,
	policy?: PathPolicyOptions,
): Promise<{ data: Buffer; mode: number; mtimeMs: number } | undefined> {
	const abs = join(root, rel);
	let linfo;
	try {
		linfo = await lstat(abs);
	} catch {
		return undefined;
	}
	if (linfo.isDirectory() || (!linfo.isFile() && !linfo.isSymbolicLink())) return undefined;
	let real: string;
	try {
		real = await realpath(abs);
	} catch {
		return undefined;
	}
	if (!isStrictlyInside(real, root)) return undefined;
	if (policy && isDeniedNodePath(real, policy)) return undefined;
	let handle: FileHandle;
	try {
		handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch {
		return undefined;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > maxBytes) return undefined;
		const data = await readCapped(handle, info.size, maxBytes);
		if (!data) return undefined;
		return { data, mode: info.mode & 0o777, mtimeMs: Math.floor(info.mtimeMs) };
	} finally {
		await handle.close();
	}
}

async function listGitFiles(folderRoot: string, args: string[]): Promise<string[]> {
	const listed = await execGit(["-C", folderRoot, ...args], {
		timeout: 15_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	if (listed.code !== 0) return [];
	const unique = new Set<string>();
	for (const entry of listed.stdout.toString("utf8").split("\0")) {
		if (entry.length > 0) unique.add(entry);
	}
	return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function walkRegularFiles(root: string): Promise<string[]> {
	const out: string[] = [];
	const queue = [""];
	let head = 0;
	let dirs = 0;
	while (head < queue.length && dirs < MAX_WALK_DIRS && out.length < MAX_WALK_FILES) {
		dirs++;
		const relDir = queue[head++]!;
		const absDir = relDir ? join(root, relDir) : root;
		let entries;
		try {
			entries = await readdir(absDir, { withFileTypes: true });
		} catch {
			continue;
		}
		// Never descend into nested git repositories inside a reviewed folder; `inventory()` reports them in `otherFiles`.
		if (relDir && entries.some((entry) => entry.name.toLowerCase() === ".git")) continue;
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			if (WALK_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
			const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				queue.push(rel);
			} else if (entry.isFile() || entry.isSymbolicLink()) {
				if (!isSkippedReviewRel(rel)) out.push(rel);
				if (out.length >= MAX_WALK_FILES) break;
			}
		}
	}
	return out;
}

/** Removes empty ancestor directories strictly below `stopRoot`. */
async function pruneEmptyDirs(filePath: string, stopRoot: string): Promise<void> {
	let cursor = dirname(filePath);
	while (isStrictlyInside(cursor, stopRoot)) {
		try {
			await rmdir(cursor);
		} catch {
			break;
		}
		cursor = dirname(cursor);
	}
}

/** Enforces the 500-file folder limit upfront so Review never truncates `bases/` and fabricates "New file" proposals. */
export async function assertFolderFileLimit(folderRoot: string): Promise<void> {
	const listed = await listGitFiles(folderRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
	let count = 0;
	for (const rel of listed) {
		if (isSkippedReviewRel(rel)) continue;
		const info = await lstat(join(folderRoot, rel)).catch(() => undefined);
		if (!info || info.isDirectory()) continue;
		count++;
		if (count > LATEX_LIMITS.files) {
			throw new NodeError("too_large", FOLDER_LIMIT_ERROR);
		}
	}
}

/** Populates `copy.copyPath` and `copy.basePath` from the owner's live `folderRoot`, returning staged non-text fingerprints. */
async function populateFolderCopy(
	folderRoot: string,
	tree: string,
	copyPath: string,
	basePath: string,
	repoRoot: string,
	policy: PathPolicyOptions,
): Promise<Record<string, string>> {
	await assertFolderFileLimit(folderRoot);
	await rm(basePath, { recursive: true, force: true });
	await mkdir(basePath, { recursive: true, mode: 0o700 });
	await mkdir(copyPath, { recursive: true, mode: 0o700 });

	const folderRel = relative(repoRoot, folderRoot);
	const treeSubpath = (rel: string) => (folderRel ? `${folderRel}/${rel}` : rel);
	const installed: Record<string, string> = Object.create(null);

	const trackedAndUntracked = await listGitFiles(folderRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
	const ignoredCandidates = (await listGitFiles(folderRoot, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"])).filter((rel) =>
		IGNORED_FIGURE_RE.test(rel),
	);

	const copiedSet = new Set<string>();
	let fileCount = 0;
	let totalBytes = 0;

	const copyOne = async (rel: string, allowBase: boolean, isIgnored: boolean): Promise<void> => {
		if (copiedSet.has(rel) || isSkippedReviewRel(rel)) return;
		if (fileCount >= LATEX_LIMITS.files) return;
		const remaining = LATEX_LIMITS.documentBytes - totalBytes;
		if (remaining <= 0) return;
		const read = await readRegularInside(folderRoot, rel, Math.min(LATEX_LIMITS.fileBytes, remaining), policy);
		if (!read) return;
		copiedSet.add(rel);
		fileCount++;
		totalBytes += read.data.length;
		const repoPath = treeSubpath(rel);
		await putInTree(tree, repoPath, read.data, read.mode || 0o600);
		const textReviewable = allowBase && !isIgnored && isReviewableText(rel, read.data);
		if (textReviewable) {
			await putInTree(basePath, rel, read.data, 0o600);
		} else {
			// Record fingerprint of staged binary/ignored/oversized files so unchanged initial files
			// are not flagged in `otherFiles`, while any agent modification IS caught.
			const fp = await fileFingerprint(join(tree, repoPath)).catch(() => undefined);
			if (fp) installed[repoPath] = fp;
		}
	};

	const trackedText = trackedAndUntracked.filter((rel) => !BINARY_EXT_RE.test(rel));
	const trackedBinaries = trackedAndUntracked.filter((rel) => BINARY_EXT_RE.test(rel));
	for (const rel of trackedText) {
		await copyOne(rel, true, false);
	}
	for (const rel of trackedBinaries) {
		await copyOne(rel, true, false);
	}
	for (const rel of ignoredCandidates) {
		await copyOne(rel, false, true);
	}

	// Remove tracked files checked out from HEAD into `copyPath` that were deleted on the owner's disk.
	const existingInCopy = await walkRegularFiles(copyPath);
	for (const rel of existingInCopy) {
		if (copiedSet.has(rel)) continue;
		if (!(await exists(join(folderRoot, rel)))) {
			const abs = join(copyPath, rel);
			await unlink(abs).catch(() => {});
			await pruneEmptyDirs(abs, copyPath);
			installed[treeSubpath(rel)] = "DELETED";
		}
	}
	return installed;
}

export async function makeFolderCopy(
	folderRoot: string,
	repo: Checkout,
	author: Pick<FileProposal, "agentId" | "sessionId" | "turnId" | "name">,
	policy: PathPolicyOptions,
	record: (copy: Copy) => void,
): Promise<Copy> {
	const rootInfo = await lstat(folderRoot);
	if (!rootInfo.isDirectory() || (await realpath(folderRoot)) !== folderRoot) {
		throw new NodeError("conflict", "The folder or its real path changed.");
	}
	await assertFolderFileLimit(folderRoot);
	const id = randomUUID();
	const parent = reviewWorktreeParent(repo.common);
	const folder = join(parent, id);
	const tree = join(folder, "tree");
	const basePath = join(folder, "bases");
	const copyPath = join(tree, relative(repo.root, folderRoot));
	if (Buffer.byteLength(copyPath) > LIMITS.maxPathBytes) {
		throw new NodeError("too_large", "The path of the Review copy is too long.");
	}
	if (resolveRealPathForPolicy(parent) !== parent) {
		throw new NodeError("conflict", "Review storage moved.");
	}
	const now = Date.now();
	const head = await reviewGit(repo.root, "rev-parse", "--verify", "HEAD");
	// Estimate extra bytes for bases/ and untracked/ignored folder files.
	let estimatedExtra = 0n;
	for (const rel of await listGitFiles(folderRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])) {
		if (isSkippedReviewRel(rel)) continue;
		const info = await lstat(join(folderRoot, rel)).catch(() => undefined);
		if (info?.isFile() && info.size <= LATEX_LIMITS.fileBytes) {
			estimatedExtra += BigInt(info.size) * 2n;
			if (estimatedExtra > BigInt(LATEX_LIMITS.documentBytes) * 2n) break;
		}
	}
	await checkFreeSpaceForTree(repo, head, estimatedExtra);

	const copy: Copy = {
		...repo,
		...author,
		id,
		kind: "folder",
		path: folderRoot,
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
	await mkdir(basePath, { mode: 0o700 });
	await mkdir(tree, { mode: 0o700 });
	const prepared: Copy = { ...copy, identity: await treeIdentity(tree) };
	record(prepared);
	await reviewGit(repo.root, "worktree", "add", "--detach", "--", tree, head);
	const admin = await verifyCopy(prepared);
	const installed = await populateFolderCopy(folderRoot, tree, copyPath, basePath, repo.root, policy);
	const sparse = await sparseState(tree);
	record({ ...prepared, admin, installed, sparse });
	if (!sameCheckout(repo, await checkout(folderRoot, policy))) {
		throw new NodeError("conflict", "The folder or branch changed while preparing Review. Try again.");
	}
	return { ...prepared, admin, installed, sparse, phase: undefined };
}

/** Watches `copyPath` and its subdirectories (up to 16 watchers) for agent edits. */
export function watchFolderCopy(
	copyPath: string,
	onChange: () => void,
	onError: (error: unknown) => void,
): { close(): void } {
	const watchers = new Map<string, FSWatcher>();
	let closed = false;
	const close = () => {
		closed = true;
		for (const w of watchers.values()) {
			try {
				w.close();
			} catch {
				/* ignore */
			}
		}
		watchers.clear();
	};

	const scan = async (startDir: string) => {
		if (closed || watchers.size >= MAX_FOLDER_WATCHERS) return;
		const queue = [startDir];
		let head = 0;
		while (!closed && head < queue.length && watchers.size < MAX_FOLDER_WATCHERS) {
			const dir = queue[head++]!;
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (!entry.isDirectory() || WALK_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
				const sub = join(dir, entry.name);
				attachDir(sub);
				queue.push(sub);
				if (watchers.size >= MAX_FOLDER_WATCHERS) break;
			}
		}
	};

	const attachDir = (dir: string) => {
		if (closed || watchers.has(dir) || watchers.size >= MAX_FOLDER_WATCHERS) return;
		try {
			const watcher = watch(dir, { persistent: false }, (event) => {
				if (event === "rename" && watchers.size < MAX_FOLDER_WATCHERS) {
					void scan(dir);
				}
				onChange();
			});
			watcher.on("error", (err) => {
				watchers.delete(dir);
				try {
					watcher.close();
				} catch {
					/* ignore */
				}
				if (dir === copyPath) {
					close();
					onError(err);
				}
			});
			watchers.set(dir, watcher);
		} catch (err) {
			if (dir === copyPath) onError(err);
		}
	};

	attachDir(copyPath);
	void scan(copyPath);

	return { close };
}

/** Scans `copy.basePath` and `copy.copyPath` and returns changed/added/deleted reviewable text files. */
export async function scanFolderDiff(
	copy: Copy,
	policy: PathPolicyOptions,
): Promise<{ files: FileProposalFile[]; latestMtimeMs: number }> {
	const [baseFiles, copyFiles] = await Promise.all([walkRegularFiles(copy.basePath), walkRegularFiles(copy.copyPath)]);
	const all = [...new Set([...baseFiles, ...copyFiles])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const folderRel = relative(copy.root, copy.path);
	const files: FileProposalFile[] = [];
	let latestMtimeMs = Math.floor((await stat(copy.copyPath).catch(() => ({ mtimeMs: copy.updatedAt }))).mtimeMs);

	for (const rel of all) {
		if (isSkippedReviewRel(rel) || BINARY_EXT_RE.test(rel)) continue;
		const [baseRead, copyRead] = await Promise.all([
			readRegularInside(copy.basePath, rel, LIMITS.maxReadBytes),
			readRegularInside(copy.copyPath, rel, LIMITS.maxReadBytes),
		]);
		if (copyRead && copyRead.mtimeMs > latestMtimeMs) latestMtimeMs = copyRead.mtimeMs;

		const baseOk = baseRead && isReviewableText(rel, baseRead.data) ? baseRead : undefined;
		const copyOk = copyRead && isReviewableText(rel, copyRead.data) ? copyRead : undefined;
		const ownerPath = join(copy.path, rel);
		if (!isStrictlyInside(resolveRealPathForPolicy(ownerPath), copy.path)) continue;
		if (isDeniedNodePath(ownerPath, policy)) continue;

		if (baseOk && copyOk) {
			if (!baseOk.data.equals(copyOk.data)) {
				files.push({
					path: rel,
					basePath: join(copy.basePath, rel),
					copyPath: join(copy.copyPath, rel),
					ownerPath,
					kind: "modified",
				});
			}
		} else if (!baseOk && copyOk) {
			// Skip files staged from owner disk into `copy.installed` (e.g. git-ignored `.svg` or >512 KiB files);
			// `inventory()` tracks any agent modification to them in `otherFiles` so they never appear as fake "New file" diffs.
			const repoRel = folderRel ? `${folderRel}/${rel}` : rel;
			const staged = copy.installed?.[repoRel];
			if (staged && staged !== "DELETED") continue;
			files.push({
				path: rel,
				copyPath: join(copy.copyPath, rel),
				ownerPath,
				kind: "added",
			});
		} else if (baseOk && !copyOk && !copyRead) {
			files.push({
				path: rel,
				basePath: join(copy.basePath, rel),
				ownerPath,
				kind: "deleted",
			});
		}
	}
	return { files, latestMtimeMs };
}

export async function folderHasChanges(copy: Copy, policy: PathPolicyOptions): Promise<boolean> {
	return (await scanFolderDiff(copy, policy)).files.length > 0;
}

/** Deterministic content hash of all reviewable text files inside `copy.copyPath` (for turn-end author tracking). */
export async function folderCopyFingerprint(copy: Copy): Promise<string> {
	const digest = createHash("sha256");
	const paths = await walkRegularFiles(copy.copyPath);
	for (const rel of paths) {
		if (isSkippedReviewRel(rel) || BINARY_EXT_RE.test(rel)) continue;
		const read = await readRegularInside(copy.copyPath, rel, LIMITS.maxReadBytes);
		if (!read || !isReviewableText(rel, read.data)) continue;
		digest.update(rel).update("\0").update(read.data).update("\0");
	}
	return digest.digest("hex");
}

function resolveFolderFile(copy: Copy, rel: string, policy: PathPolicyOptions) {
	if (!isSafeRelPath(rel) || isForbiddenConfigPath(rel)) {
		throw new NodeError("invalid", `invalid file path in folder proposal: ${rel}`);
	}
	const ownerFile = join(copy.path, rel);
	const baseFile = join(copy.basePath, rel);
	const copyFile = join(copy.copyPath, rel);
	if (
		!isStrictlyInside(ownerFile, copy.path) ||
		!isStrictlyInside(resolveRealPathForPolicy(ownerFile), copy.path) ||
		!isStrictlyInside(baseFile, copy.basePath) ||
		!isStrictlyInside(resolveRealPathForPolicy(baseFile), copy.basePath) ||
		!isStrictlyInside(copyFile, copy.copyPath) ||
		!isStrictlyInside(resolveRealPathForPolicy(copyFile), copy.copyPath)
	) {
		throw new NodeError("outside_roots", `file path ${rel} escapes the reviewed folder`);
	}
	assertAllowedNodePath(ownerFile, policy);
	return { rel, ownerFile, baseFile, copyFile };
}

async function readOptionalText(path: string): Promise<Buffer | undefined> {
	if (!(await exists(path))) return undefined;
	return readText(path);
}

/**
 * Extracts repo-relative paths of figures/assets referenced by a text file inside `copy.copyPath`
 * (LaTeX `\includegraphics`, Typst `image(...)`, Web `src`/`poster`/`href`/`url(...)`, Markdown links).
 */
export function extractFolderFigureRefs(
	copy: Copy,
	textRelPath: string,
	text: string,
	candidates: ReadonlySet<string>,
): Set<string> {
	const found = new Set<string>();
	const folderRel = relative(copy.root, copy.path);
	const textDir = textRelPath.includes("/") ? textRelPath.slice(0, textRelPath.lastIndexOf("/")) : "";

	const resolveRel = (baseDir: string, raw: string): string | undefined => {
		const cleaned = raw.trim().split("#", 1)[0]!.split("?", 1)[0]!.trim();
		if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(cleaned)) {
			return undefined;
		}
		const combined = baseDir ? `${baseDir}/${cleaned}` : cleaned;
		const stack: string[] = [];
		for (const part of combined.split("/")) {
			if (part === "" || part === ".") continue;
			if (part === "..") {
				if (stack.length === 0) return undefined;
				stack.pop();
			} else {
				if (part.toLowerCase() === ".git") return undefined;
				stack.push(part);
			}
		}
		if (stack.length === 0) return undefined;
		const rel = stack.join("/");
		if (!isSafeRelPath(rel) || isForbiddenConfigPath(rel)) return undefined;
		return folderRel ? `${folderRel}/${rel}` : rel;
	};

	const tryAdd = (raw: string, exts: readonly string[] = [""]) => {
		const bases = textDir ? [textDir, ""] : [""];
		for (const base of bases) {
			for (const ext of exts) {
				const repoRel = resolveRel(base, `${raw}${ext}`);
				if (repoRel && candidates.has(repoRel)) {
					found.add(repoRel);
					return;
				}
			}
		}
	};

	if (/\.(?:tex|ltx|sty|cls)$/i.test(textRelPath)) {
		const stripped = text.replace(/(?<!\\)%.*$/gm, "");
		for (const match of stripped.matchAll(/\\includegraphics(?:\s*\[[^\]]*\])?\s*\{([^{}\r\n]+)\}/g)) {
			if (match[1]) tryAdd(match[1], LATEX_GRAPHIC_EXTS);
		}
	} else if (/\.typ$/i.test(textRelPath)) {
		for (const match of text.matchAll(/\bimage\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/g)) {
			const raw = match[1] ?? match[2];
			if (raw) tryAdd(raw);
		}
	} else if (/\.(?:html?|css)$/i.test(textRelPath)) {
		for (const match of text.matchAll(/\b(?:src|poster|href)\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi)) {
			const raw = match[1] ?? match[2];
			if (raw) tryAdd(raw);
		}
		for (const match of text.matchAll(/url\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^)\s'"\r\n]+))\s*\)/gi)) {
			const raw = match[1] ?? match[2] ?? match[3];
			if (raw) tryAdd(raw);
		}
	} else if (/\.(?:md|markdown|mdown)$/i.test(textRelPath)) {
		for (const raw of localImageLinks(text)) tryAdd(raw);
	}
	return found;
}

/** Publishes complete bytes to `dest` atomically without EVER overwriting an existing owner file. */
async function publishExclusive(dest: string, bytes: Buffer, mode: number, scratchDir: string): Promise<void> {
	const tmp = join(scratchDir, `.picture-${randomUUID()}`);
	const file = await open(tmp, "wx", mode || 0o644);
	try {
		try {
			await file.writeFile(bytes);
		} finally {
			await file.close();
		}
		try {
			await link(tmp, dest);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EXDEV") {
				const out = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode || 0o644);
				try {
					await out.writeFile(bytes);
				} finally {
					await out.close();
				}
			} else {
				throw error;
			}
		}
	} finally {
		await unlink(tmp).catch(() => {});
	}
}

/**
 * Computes `item.pictures` for changed figures inside `copy.copyPath` that are referenced by changed text files.
 * Returns pictures (with `issue` when colliding or unreadable) and the set of clean picture paths that may be
 * subtracted from `otherFiles`.
 */
export async function folderProposalPictures(
	copy: Copy,
	changedFiles: readonly FileProposalFile[],
	otherFiles: readonly string[],
	policy: PathPolicyOptions,
): Promise<{ pictures: NonNullable<FileProposal["pictures"]>; cleanPaths: Set<string> }> {
	if (changedFiles.length === 0 || otherFiles.length === 0) {
		return { pictures: [], cleanPaths: new Set() };
	}
	const otherSet = new Set(otherFiles);
	const referenced = new Set<string>();
	for (const file of changedFiles) {
		if (!file.copyPath) continue;
		const text = await readOptionalText(file.copyPath).catch(() => undefined);
		if (!text) continue;
		for (const ref of extractFolderFigureRefs(copy, file.path, text.toString("utf8"), otherSet)) {
			referenced.add(ref);
		}
	}
	const pictures: NonNullable<FileProposal["pictures"]> = [];
	const cleanPaths = new Set<string>();
	let remaining = totalLimit;
	for (const repoRel of [...referenced].sort()) {
		const source = join(copy.tree, repoRel);
		const dest = join(copy.root, repoRel);
		try {
			assertAllowedNodePath(dest, policy);
			if (!isStrictlyInside(source, copy.copyPath) || !isStrictlyInside(dest, copy.path)) {
				throw new Error("Outside folder.");
			}
			const bytes = await readImage(source, remaining, policy);
			remaining -= bytes.length;
			if (resolveRealPathForPolicy(dirname(dest)) !== dirname(dest)) {
				throw new Error("The destination changed.");
			}
			const existing = await lstat(dest).catch((e: NodeJS.ErrnoException) => {
				if (e.code !== "ENOENT") throw e;
				return undefined;
			});
			if (existing) {
				if (!existing.isFile() || !bytes.equals(await readImage(dest, imageLimit, policy))) {
					throw Object.assign(new Error(), { code: "EEXIST" });
				}
			}
			pictures.push({ path: repoRel });
			cleanPaths.add(repoRel);
		} catch (error) {
			const issue =
				(error as NodeJS.ErrnoException).code === "EEXIST"
					? "Already exists in your folder; not overwritten."
					: "This picture could not be copied.";
			pictures.push({ path: repoRel, issue });
		}
	}
	return { pictures, cleanPaths };
}

/** Installs changed figures inside `copy.copyPath` referenced by an accepted text file, never overwriting existing owner files. */
async function installReferencedPictures(
	copy: Copy,
	textRelPath: string,
	acceptedText: Buffer,
	deps: FolderDecisionDeps,
): Promise<NonNullable<FileReview["pictureIssues"]>> {
	const { otherFiles } = await inventory(copy);
	if (otherFiles.length === 0) return [];
	const refs = extractFolderFigureRefs(copy, textRelPath, acceptedText.toString("utf8"), new Set(otherFiles));
	if (refs.size === 0) return [];

	const issues: NonNullable<FileReview["pictureIssues"]> = [];
	const newlyInstalled: Record<string, string> = Object.create(null);
	let remaining = totalLimit;

	for (const repoRel of [...refs].sort()) {
		const source = join(copy.tree, repoRel);
		const dest = join(copy.root, repoRel);
		try {
			assertAllowedNodePath(dest, deps.policy);
			if (!isStrictlyInside(source, copy.copyPath) || !isStrictlyInside(dest, copy.path)) {
				throw new Error("Outside folder.");
			}
			const srcInfo = await lstat(source);
			const bytes = await readImage(source, remaining, deps.policy);
			remaining -= bytes.length;
			const fp = `${srcInfo.mode}:${hash(bytes)}`;

			const existing = await lstat(dest).catch((e: NodeJS.ErrnoException) => {
				if (e.code !== "ENOENT") throw e;
				return undefined;
			});
			if (existing) {
				if (!existing.isFile() || !bytes.equals(await readImage(dest, imageLimit, deps.policy))) {
					issues.push({ path: repoRel, issue: "Already exists in your folder; not overwritten." });
					continue;
				}
			} else {
				await ensureDirInside(dirname(dest), copy.path, deps.policy);
				await publishExclusive(dest, bytes, srcInfo.mode & 0o777, dirname(copy.tree));
			}
			newlyInstalled[repoRel] = fp;
		} catch (error) {
			const issue =
				(error as NodeJS.ErrnoException).code === "EEXIST"
					? "Already exists in your folder; not overwritten."
					: "This picture could not be copied.";
			issues.push({ path: repoRel, issue });
		}
	}
	if (Object.keys(newlyInstalled).length > 0) {
		copy.installed = { ...copy.installed, ...newlyInstalled };
		deps.replace(copy);
	}
	return issues;
}

export interface FolderDecisionDeps {
	files: Pick<Files, "write">;
	policy: PathPolicyOptions;
	continues: (copy: Copy) => Promise<boolean>;
	replace: (copy: Copy) => void;
	branchWarning: string;
}

/** Creates missing subdirectories along `dir` strictly below `root`, rejecting symlink escapes or non-dirs. */
async function ensureDirInside(dir: string, root: string, policy: PathPolicyOptions): Promise<void> {
	const rel = relative(root, dir);
	if (!rel) return;
	if (!isSafeRelPath(rel) || isForbiddenConfigPath(rel)) {
		throw new NodeError("outside_roots", `directory ${rel} escapes the reviewed folder`);
	}
	let cursor = root;
	for (const segment of rel.split("/")) {
		const next = join(cursor, segment);
		let info;
		try {
			info = await lstat(next);
		} catch (error) {
			if (isMissing(error)) {
				await mkdir(next);
				cursor = next;
				continue;
			}
			throw error;
		}
		if (info.isSymbolicLink()) {
			const resolved = await realpath(next).catch(() => {
				throw new NodeError("outside_roots", `directory ${rel} points through a broken symbolic link`);
			});
			if (!isStrictlyInside(resolved, root)) {
				throw new NodeError("outside_roots", `directory ${rel} escapes the reviewed folder`);
			}
			assertAllowedNodePath(resolved, policy);
			if (!(await stat(resolved)).isDirectory()) {
				throw new NodeError("not_a_directory", `${rel} has a non-directory ancestor`);
			}
			cursor = resolved;
		} else {
			if (!info.isDirectory()) {
				throw new NodeError("not_a_directory", `${rel} has a non-directory ancestor`);
			}
			assertAllowedNodePath(next, policy);
			cursor = next;
		}
	}
}

export async function decideFolderFile(
	copy: Copy,
	change: Extract<Requests["review.set"]["change"], { kind: "accept" | "reject" }>,
	deps: FolderDecisionDeps,
): Promise<NonNullable<FileReview["pictureIssues"]>> {
	if (!change.file) throw new NodeError("invalid", "Specify the file in the folder proposal.");
	await verifyCopy(copy);
	const { ownerFile, baseFile, copyFile } = resolveFolderFile(copy, change.file, deps.policy);

	const [base, proposed] = await Promise.all([readOptionalText(baseFile), readOptionalText(copyFile)]);
	const currentBaseHash = base ? hash(base) : ABSENT_HASH;
	const currentCopyHash = proposed ? hash(proposed) : ABSENT_HASH;
	if (currentBaseHash !== change.baseHash || currentCopyHash !== change.copyHash) {
		throw new NodeError("conflict", "The proposal changed. Review the latest version.");
	}
	const bytes = checkText(Buffer.from(fromBase64Url(change.data)!));

	if (change.kind === "accept") {
		if (!(await deps.continues(copy))) throw new NodeError("conflict", deps.branchWarning);

		if (change.copyHash === ABSENT_HASH) {
			// Accepting a deletion: `data` must be empty. Either the owner already deleted `ownerFile`
			// (`savedHash === ABSENT_HASH`), or the node verifies CAS + unmodified content and deletes it.
			if (!base || bytes.length !== 0) {
				throw new NodeError("conflict", "The proposal changed. Review the latest version.");
			}
			if (await exists(ownerFile)) {
				const disk = await readText(ownerFile);
				if (hash(disk) !== change.savedHash) {
					throw new NodeError("conflict", "The saved file changed.");
				}
				if (plain(disk) !== plain(base)) {
					throw new NodeError("conflict", "The saved words here have changed since the proposal. It is still open.");
				}
				await unlink(ownerFile);
				await pruneEmptyDirs(ownerFile, copy.path);
			} else if (change.savedHash !== ABSENT_HASH) {
				throw new NodeError("conflict", "The saved file changed.");
			}
			await unlink(baseFile);
			await pruneEmptyDirs(baseFile, copy.basePath);
			const folderRel = relative(copy.root, copy.path);
			const repoRel = folderRel ? `${folderRel}/${change.file}` : change.file;
			copy.installed = { ...copy.installed, [repoRel]: "DELETED" };
			deps.replace(copy);
			return [];
		}

		if (change.baseHash === ABSENT_HASH) {
			// Accepting an added file: either the node creates parent dirs + `ownerFile` (`savedHash === ABSENT_HASH`),
			// or the owner already wrote `ownerFile` (`savedHash === hash(disk)`).
			if (change.savedHash === ABSENT_HASH) {
				if (await exists(ownerFile)) {
					throw new NodeError("conflict", "The saved file already exists.");
				}
				await ensureDirInside(dirname(ownerFile), copy.path, deps.policy);
				await deps.files.write(ownerFile, bytes, { absent: true });
			} else {
				const disk = await readOptionalText(ownerFile);
				if (!disk || hash(disk) !== change.savedHash) {
					throw new NodeError("conflict", "The saved file changed.");
				}
				const state = editState(plain(disk), "", plain(bytes));
				if (state === "unclear") {
					throw new NodeError("conflict", "The saved words here have changed since the proposal. It is still open.");
				}
				if (state === "missing") {
					throw new NodeError("conflict", "The saved file does not contain this edit. The proposal is still open.");
				}
			}
			const pictureIssues = await installReferencedPictures(copy, change.file, bytes, deps);
			await mkdir(dirname(baseFile), { recursive: true, mode: 0o700 });
			await deps.files.write(baseFile, bytes, { absent: true });
			const folderRel = relative(copy.root, copy.path);
			const repoRel = folderRel ? `${folderRel}/${change.file}` : change.file;
			if (copy.installed?.[repoRel] === "DELETED") {
				const nextInstalled = { ...copy.installed };
				delete nextInstalled[repoRel];
				copy.installed = nextInstalled;
				deps.replace(copy);
			}
			return pictureIssues;
		}

		const disk = await readOptionalText(ownerFile);
		if (!disk || hash(disk) !== change.savedHash) {
			throw new NodeError("conflict", "The saved file changed.");
		}
		const state = editState(plain(disk), plain(base!), plain(bytes));
		if (state === "unclear") {
			throw new NodeError("conflict", "The saved words here have changed since the proposal. It is still open.");
		}
		if (state === "missing") {
			throw new NodeError("conflict", "The saved file does not contain this edit. The proposal is still open.");
		}
		const pictureIssues = await installReferencedPictures(copy, change.file, bytes, deps);
		await deps.files.write(baseFile, bytes, { hash: change.baseHash });
		return pictureIssues;
	}

	// Reject
	if (change.baseHash === ABSENT_HASH) {
		// Rejecting an added file: empty `bytes` unlinks it from the copy; non-empty updates it.
		if (!proposed) throw new NodeError("conflict", "The proposal changed. Review the latest version.");
		if (bytes.length === 0) {
			await unlink(copyFile);
			await pruneEmptyDirs(copyFile, copy.copyPath);
		} else {
			await deps.files.write(copyFile, bytes, { hash: change.copyHash });
		}
		return [];
	}

	if (change.copyHash === ABSENT_HASH) {
		// Rejecting a deletion: restore file into copy.
		if (!base) throw new NodeError("conflict", "The proposal changed. Review the latest version.");
		await mkdir(dirname(copyFile), { recursive: true, mode: 0o700 });
		await deps.files.write(copyFile, bytes, { absent: true });
		return [];
	}

	// Rejecting a modification: CAS-write rejected bytes to copy.
	await deps.files.write(copyFile, bytes, { hash: change.copyHash });
	return [];
}

export interface FolderRebaseDeps {
	files: Pick<Files, "write">;
	policy: PathPolicyOptions;
	continues: (copy: Copy, repo: Checkout) => Promise<boolean>;
	requireIdle: (copy: Copy) => void;
	replace: (copy: Copy) => void;
	changed: (path: string) => void;
	branchWarning: string;
}

export async function rebaseFolderCopy(
	copy: Copy,
	current: Checkout,
	deps: FolderRebaseDeps,
): Promise<{ copy: Copy; fingerprint: string }> {
	await verifyCopy(copy);
	const switched = !(await deps.continues(copy, current));
	if (switched) {
		const hasChanges = await folderHasChanges(copy, deps.policy);
		const { headChanged, otherFileCount } = await inventory(copy);
		if (hasChanges || headChanged || otherFileCount || copy.root !== current.root || copy.common !== current.common) {
			throw new NodeError("conflict", deps.branchWarning);
		}
		deps.requireIdle(copy);
		const head = await reviewGit(current.root, "rev-parse", "--verify", "HEAD");
		deps.requireIdle(copy);
		await reviewGit(copy.tree, "switch", "--no-overwrite-ignore", "--discard-changes", "--detach", head);
		const installed = await populateFolderCopy(copy.path, copy.tree, copy.copyPath, copy.basePath, copy.root, deps.policy);
		const priorHeads = new Set(copy.priorHeads);
		if (copy.head) priorHeads.add(copy.head);
		const updated: Copy = {
			...copy,
			head,
			priorHeads: [...priorHeads],
			installed,
			branch: current.branch,
			sparse: await sparseState(copy.tree),
		};
		deps.replace(updated);
		deps.changed(copy.path);
		return { copy: updated, fingerprint: await folderCopyFingerprint(updated) };
	}

	// Same branch: rebase each text file whose owner disk version diverged from `bases/`.
	const [ownerListed, baseFiles, copyFiles] = await Promise.all([
		listGitFiles(copy.path, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
		walkRegularFiles(copy.basePath),
		walkRegularFiles(copy.copyPath),
	]);
	const all = [...new Set([...ownerListed, ...baseFiles, ...copyFiles])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	let idleChecked = false;
	let anyChanged = false;

	const ensureIdle = () => {
		if (idleChecked) return;
		deps.requireIdle(copy);
		idleChecked = true;
	};

	for (const rel of all) {
		if (isSkippedReviewRel(rel) || BINARY_EXT_RE.test(rel)) continue;
		const ownerFile = join(copy.path, rel);
		const baseFile = join(copy.basePath, rel);
		const copyFile = join(copy.copyPath, rel);
		if (!isStrictlyInside(resolveRealPathForPolicy(ownerFile), copy.path)) continue;
		if (isDeniedNodePath(ownerFile, deps.policy)) continue;

		const [diskRead, baseRead, copyRead] = await Promise.all([
			readRegularInside(copy.path, rel, LIMITS.maxReadBytes, deps.policy),
			readRegularInside(copy.basePath, rel, LIMITS.maxReadBytes),
			readRegularInside(copy.copyPath, rel, LIMITS.maxReadBytes),
		]);
		const disk = diskRead && isReviewableText(rel, diskRead.data) ? diskRead.data : undefined;
		const base = baseRead && isReviewableText(rel, baseRead.data) ? baseRead.data : undefined;
		const proposed = copyRead && isReviewableText(rel, copyRead.data) ? copyRead.data : undefined;

		if (base && disk && !disk.equals(base)) {
			await ensureIdle();
			if (!proposed) {
				// Agent deleted while owner edited -> conflict, keep base for outdated marks.
				continue;
			}
			if (base.equals(proposed)) {
				// Agent had not edited this file -> fast-forward both copy and base to disk.
				await deps.files.write(copyFile, disk, { hash: hash(proposed) });
				await deps.files.write(baseFile, disk, { hash: hash(base) });
				anyChanged = true;
				continue;
			}
			const merged = mergeTextBuffers(base, disk, proposed);
			if (!merged) continue; // Conflict: keep common ancestor for outdated marks.
			if (!merged.equals(proposed)) {
				await deps.files.write(copyFile, merged, { hash: hash(proposed) });
			}
			await deps.files.write(baseFile, disk, { hash: hash(base) });
			anyChanged = true;
		} else if (!base && disk && !proposed) {
			// Owner added a new text file -> mirror into copy and base.
			await ensureIdle();
			await mkdir(dirname(copyFile), { recursive: true, mode: 0o700 });
			await mkdir(dirname(baseFile), { recursive: true, mode: 0o700 });
			await deps.files.write(copyFile, disk, { absent: true });
			await deps.files.write(baseFile, disk, { absent: true });
			const folderRel = relative(copy.root, copy.path);
			const repoRel = folderRel ? `${folderRel}/${rel}` : rel;
			if (copy.installed?.[repoRel] === "DELETED") {
				const nextInstalled = { ...copy.installed };
				delete nextInstalled[repoRel];
				copy.installed = nextInstalled;
				deps.replace(copy);
			}
			anyChanged = true;
		} else if (base && !disk && proposed && base.equals(proposed)) {
			// Owner deleted an untouched file -> remove from both copy and base.
			await ensureIdle();
			await unlink(copyFile).catch((e) => {
				if (!isMissing(e)) throw e;
			});
			await unlink(baseFile).catch((e) => {
				if (!isMissing(e)) throw e;
			});
			await pruneEmptyDirs(copyFile, copy.copyPath);
			await pruneEmptyDirs(baseFile, copy.basePath);
			const folderRel = relative(copy.root, copy.path);
			const repoRel = folderRel ? `${folderRel}/${rel}` : rel;
			copy.installed = { ...copy.installed, [repoRel]: "DELETED" };
			deps.replace(copy);
			anyChanged = true;
		}
	}

	if (anyChanged) deps.changed(copy.path);
	return { copy, fingerprint: await folderCopyFingerprint(copy) };
}

function mergeTextBuffers(base: Buffer, disk: Buffer, proposed: Buffer): Buffer | undefined {
	const [before, mine, theirs] = [plain(base), plain(disk), plain(proposed)];
	if (holds(mine, before, theirs)) return disk;
	if (holds(theirs, before, mine)) return proposed;
	const changes = [];
	for (const h of hunks(before, theirs)) {
		const state = editState(mine, before, applyChanges(before, [h]));
		if (state === "unclear") return undefined;
		if (state === "missing") changes.push(h);
	}
	const requested = applyChanges(before, changes);
	const parts = merge(before, mine, requested);
	if (conflictsIn(parts)) return undefined;
	const result = pick(parts, "mine");
	if (!holds(result, before, requested)) return undefined;
	if (result === mine) return disk;
	const bom = proposed.toString().startsWith("\ufeff") ? "\ufeff" : "";
	try {
		return checkText(Buffer.from(bom + (proposed.includes("\r\n") ? result.replaceAll("\n", "\r\n") : result)));
	} catch (error) {
		if (asNodeError(error).code === "too_large") return undefined;
		throw error;
	}
}
