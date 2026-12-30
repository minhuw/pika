/** Direct/Review belongs to the real file, not to an editor, browser connection or Git branch. */
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fromBase64Url, type FileProposal, type FileReview, type Request } from "@pika/protocol/protocol";
import { applyChanges, conflictsIn, editState, holds, hunks, merge, pick } from "../../docs-text/src/merge.ts";
import { inside } from "./checkouts.ts";
import { asNodeError, NodeError } from "./errors.ts";
import { writeTarget, type Files } from "./files.ts";
import { writeAtomic } from "./paths.ts";
import {
	assertFolderFileLimit,
	decideFolderFile,
	folderCopyFingerprint,
	folderHasChanges,
	folderProposalPictures,
	makeFolderCopy,
	rebaseFolderCopy,
	scanFolderDiff,
	watchFolderCopy,
} from "./review-folder.ts";
import { imageNames, proposalPictures } from "./review-images.ts";
import {
	checkout,
	continuedCheckout,
	checkText,
	followBranch,
	interruptedRemoval,
	inventory,
	legacyReviewWorktreeParent,
	makeCopy,
	readText,
	removeCopy,
	reviewWorktreeParent,
	sameCheckout,
	verifyCopy,
	type Checkout,
	type Copy,
} from "./review-worktree.ts";
import { assertAllowedNodePath, resolveRealPathForPolicy, type PathPolicyOptions } from "./store.ts";

export type ReviewCall =
	| { kind: "start" | "end"; turnId: string }
	| { kind: "tool"; path: string; turnId: string; writeId?: string }
	| { kind: "written"; writeId: string };

interface Options extends PathPolicyOptions {
	files: Pick<Files, "write">;
	changed: (path: string) => void;
	log: (message: string) => void;
	inUse: (tree: string, agentId: string) => boolean;
	resident?: (tree: string) => string | undefined;
	activity?: (agentId: string) => { hostPid?: number; background: boolean };
}

interface Registry {
	version: 1;
	review: string[];
	copies: Copy[];
}

/** Compare document words. The owner's editor preserves its BOM and line endings. */
const plain = (bytes: Buffer) =>
	bytes
		.toString()
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n");
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const registryWarning = "Review records are unreadable. Reset Review to keep the old records and start again.";
const markdown = /\.(?:md|markdown|mdown)$/i;
function missing(label: string) {
	return (error: unknown): never => {
		if (asNodeError(error).code === "not_found") throw new NodeError("conflict", `${label} is missing. The owner's file was left alone.`);
		throw error;
	};
}
const branchWarning = "The checkout or branch changed. Review the original branch before accepting.";
const describe = (error: unknown) => {
	const e = asNodeError(error);
	return e.code === "not_found"
		? "A file was deleted or renamed. Nothing was recreated."
		: e.message === "ENOSPC"
			? "The disk is full. Make room and try again."
			: e.message;
};

/** Follow a dangling link too. A write through it must not recreate a reviewed file after a rename. */
async function realTarget(path: string) {
	try {
		return await writeTarget(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		// Pi can create directories for a completely new file.
		return resolveRealPathForPolicy(path);
	}
}

/** A malformed receipt must not shut off every other file. Preserve the old registry before rewriting it. */
function load(path: string, damaged: () => void): Registry {
	try {
		const state: Registry = JSON.parse(readFileSync(path, "utf8"));
		if (state.version !== 1 || !Array.isArray(state.review) || !Array.isArray(state.copies)) throw new Error(registryWarning);
		const review = state.review.filter((path) => typeof path === "string" && isAbsolute(path));
		const copies = state.copies.filter(
			(c) =>
				c &&
				typeof c.id === "string" &&
				typeof c.agentId === "string" &&
				typeof c.identity === "string" &&
				typeof c.admin === "string" &&
				typeof c.branch === "string" &&
				(!c.kind || c.kind === "file" || c.kind === "folder") &&
				(!c.phase || c.phase === "creating" || c.phase === "removing") &&
				[c.path, c.tree, c.basePath, c.copyPath, c.root, c.common].every((path) => typeof path === "string" && isAbsolute(path)),
		);
		if (review.length !== state.review.length || copies.length !== state.copies.length) damaged();
		return { version: 1, review, copies };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return { version: 1, review: [], copies: [] };
	}
}

function ownerGitDir(root: string): string | undefined {
	try {
		const dotGit = join(root, ".git");
		if (statSync(dotGit).isDirectory()) return dotGit;
		const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
		return match ? resolve(root, match[1]!.trim()) : undefined;
	} catch {
		return undefined;
	}
}

export class LocalReview {
	readonly #options: Options;
	readonly #registry: string;
	readonly #watches = new Map<string, { close(): void }>();
	readonly #headWatches = new Map<string, FSWatcher>();
	readonly #active = new Set<string>();
	// A grant expires on Pi's tool result, not when checking the path returns.
	readonly #writes = new Map<string, { agentId: string; id?: string }>();
	readonly #turnStart = new Map<string, string>();
	#state: Registry;
	#unreadable = false;
	#damaged = false;
	#closed = false;
	readonly #tails = new Map<string, Promise<void>>();
	#closing = false;

	constructor(options: Options) {
		this.#options = options;
		this.#registry = join(options.nodeHome, "file-review.json");
		try {
			this.#state = load(this.#registry, () => {
				this.#damaged = true;
				options.log("An invalid Review receipt was left out. The original registry will be kept.");
			});
		} catch {
			this.#state = { version: 1, review: [], copies: [] };
			this.#unreadable = true;
			options.log(registryWarning);
		}
		for (const copy of this.#state.copies) this.#watch(copy);
	}

	#watch(copy: Copy) {
		const failed = (error: unknown) => {
			this.#watches.get(copy.id)?.close();
			this.#watches.delete(copy.id);
			this.#options.log(`Review cannot watch ${copy.copyPath}: ${describe(error)}`);
		};
		// Before the return for folders: a switch of the branch counts for them too.
		if (!this.#headWatches.has(copy.id)) {
			const gitDir = ownerGitDir(copy.root);
			if (gitDir) {
				try {
					const headWatcher = watch(gitDir, { persistent: false }, (_, name) => {
						if (!name || name === "HEAD") this.#options.changed(copy.path);
					});
					this.#headWatches.set(copy.id, headWatcher);
					headWatcher.on("error", () => {
						this.#headWatches.get(copy.id)?.close();
						this.#headWatches.delete(copy.id);
					});
				} catch {
					// Best-effort: branch switches are also invalidated by the client when worktree branch updates.
				}
			}
		}
		if (copy.kind === "folder") {
			this.#watches.set(
				copy.id,
				watchFolderCopy(copy.copyPath, () => this.#options.changed(copy.path), failed),
			);
			return;
		}
		try {
			// Watch the directory, since editors and Git replace the inode on save.
			const watcher = watch(dirname(copy.copyPath), { persistent: false }, (_, name) => {
				if (!name || name === basename(copy.copyPath)) this.#options.changed(copy.path);
			});
			this.#watches.set(copy.id, watcher);
			watcher.on("error", failed);
		} catch (error) {
			failed(error);
		}
	}

	async close() {
		this.#closing = true;
		let timeout: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				Promise.all(this.#tails.values()),
				new Promise<void>((resolve) => {
					timeout = setTimeout(resolve, 5_000);
				}),
			]);
		} finally {
			clearTimeout(timeout);
			this.#closed = true;
		}
		for (const watcher of this.#watches.values()) watcher.close();
		this.#watches.clear();
		for (const watcher of this.#headWatches.values()) watcher.close();
		this.#headWatches.clear();
	}

	#backup() {
		const backup = this.#registry + "." + Date.now() + ".backup";
		copyFileSync(this.#registry, backup, constants.COPYFILE_EXCL);
		return backup;
	}

	#save(state: Registry) {
		if (this.#closed) throw new NodeError("io", "Review is closed.");
		if (this.#damaged) {
			this.#backup();
			this.#damaged = false;
		}
		writeAtomic(this.#registry, JSON.stringify(state));
		this.#state = state;
	}

	#replace(copy: Copy) {
		this.#save({ ...this.#state, copies: this.#state.copies.map((c) => (c.id === copy.id ? copy : c)) });
	}

	// A single synchronous registry write merges each change into the latest state. Only operations
	// on the same document need to queue behind a potentially slow Git operation.
	#run<T>(path: string, fn: () => Promise<T>): Promise<T> {
		if (this.#closing) return Promise.reject(new NodeError("io", "Review is shutting down."));
		const result = (this.#tails.get(path) ?? Promise.resolve()).then(fn);
		const done = () => {
			if (this.#tails.get(path) === tail) this.#tails.delete(path);
		};
		const tail = result.then(done, done);
		this.#tails.set(path, tail);
		return result;
	}

	#each(agentId: string, fn: (c: Copy) => Promise<void>) {
		const copies = this.#state.copies.filter((c) => c.agentId === agentId);
		return Promise.all(
			copies.map(({ path, id }) =>
				this.#run(path, async () => {
					const c = this.#state.copies.find((copy) => copy.id === id);
					if (!c) return;
					try {
						await fn(c);
					} catch (error) {
						this.#options.changed(path);
						this.#options.log(`Review: ${describe(error)}`);
					}
				}),
			),
		);
	}

	// realpath resolves symbolic links, but two hard links can still name a reviewed file.
	// Device numbers are compared only for live stats, never across daemon restarts.
	async #target(input: string) {
		const path = await realTarget(input);
		if (!this.#state.review.length || this.#state.review.includes(path)) return path;
		const info = await stat(path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
			if (e.code !== "ENOENT") throw e;
		});
		if (!info) return path;
		const folded = path.normalize().toLowerCase();
		for (const candidate of this.#state.review) {
			if (info.nlink < 2n && candidate.normalize().toLowerCase() !== folded) continue;
			const other = await stat(candidate, { bigint: true }).catch(() => undefined);
			if (other && info.ino === other.ino && info.dev === other.dev) return candidate;
		}
		return path;
	}

	async #checkout(path: string, checkFolderLimit = false): Promise<Checkout> {
		const info = await stat(path).catch((e: NodeJS.ErrnoException) => {
			if (e.code === "ENOENT") return undefined;
			throw e;
		});
		if (info?.isDirectory()) {
			const repo = await checkout(path, this.#options);
			if (checkFolderLimit) await assertFolderFileLimit(path);
			return repo;
		}
		if (!markdown.test(path)) throw new NodeError("unsupported", "Choose a Markdown document for Review.");
		await readText(path);
		return checkout(path, this.#options);
	}

	async #findReviewed(path: string): Promise<{ owner: string; isFolder: boolean } | undefined> {
		if (this.#state.review.includes(path)) {
			const info = await stat(path).catch(() => undefined);
			return { owner: path, isFolder: info?.isDirectory() === true };
		}
		let best: string | undefined;
		for (const candidate of this.#state.review) {
			if (!inside(path, candidate)) continue;
			if (!best || candidate.length > best.length) best = candidate;
		}
		if (!best) return undefined;
		const info = await stat(best).catch(() => undefined);
		if (!info?.isDirectory()) return undefined;
		return { owner: best, isFolder: true };
	}

	async #prepare(path: string, author: Pick<FileProposal, "agentId" | "sessionId" | "turnId" | "name">): Promise<Copy> {
		if (!this.#state.review.includes(path)) throw new NodeError("conflict", "This file is in Direct.");
		const isFolder = (await stat(path).catch(() => undefined))?.isDirectory() === true;
		const repo = await this.#checkout(path);
		const existing = this.#state.copies.find(
			(c) => c.path === path && c.agentId === author.agentId && (!author.sessionId || !c.sessionId || c.sessionId === author.sessionId),
		);
		if (existing) {
			if (existing.phase) {
				await this.#settle(existing);
				if (this.#state.copies.some((c) => c.id === existing.id))
					throw new NodeError("conflict", "The Review copy was interrupted. Check the copy before trying again.");
				return this.#prepare(path, author);
			}
			if (!sameCheckout(existing, repo)) return (await this.#rebase(existing, repo)).copy;
			if (existing.kind === "folder") await verifyCopy(existing).catch(missing("The Review worktree or its Git record"));
			else await this.#texts(existing);
			return existing;
		}
		let pending: Copy | undefined;
		let copy: Copy;
		const record = (receipt: Copy) => {
			if (this.#state.copies.some((c) => c.id === receipt.id)) this.#replace(receipt);
			else this.#save({ ...this.#state, copies: [...this.#state.copies, receipt] });
			pending = receipt;
		};
		try {
			copy = isFolder
				? await makeFolderCopy(path, repo, author, this.#options, record)
				: await makeCopy(path, repo, author, this.#options, record);
		} catch (error) {
			if (pending) await this.#settle(pending).catch((e) => this.#options.log("Review cleanup: " + describe(e)));
			throw error;
		}
		this.#replace(copy);
		this.#watch(copy);
		this.#options.changed(path);
		return copy;
	}

	/** A rebase replaces two files. Finish its second rename after a crash only if the copy is exactly as planned. */
	async #texts(c: Copy, listing?: FileProposal) {
		await verifyCopy(c).catch(missing("The Review worktree or its Git record"));
		// A lost base or a broken text file must not hide the rest of the agent's work.
		let images: string[] = [];
		if (listing) {
			const { otherFiles, otherFileCount, headChanged, changedImages } = await inventory(c);
			if (otherFileCount) {
				listing.otherFiles = otherFiles;
				listing.otherFileCount = otherFileCount;
			}
			images = changedImages;
			if (headChanged) listing.headChanged = true;
		}
		const proposed = await readText(c.copyPath).catch(missing("The proposed document in the copy"));
		return { base: await readText(c.basePath).catch(missing("The Review base")), proposed, images };
	}

	/** Keep outstanding decisions on the same checkout through a branch rename
	 * or a commit by the owner on a detached HEAD. A real switch stays separate. */
	async #continues(c: Copy, repo: Checkout) {
		if (sameCheckout(c, repo)) return true;
		if (!(await continuedCheckout(c, repo))) return false;
		c.branch = repo.branch;
		this.#replace(c);
		return true;
	}

	async #install(c: Copy, base: Buffer, proposed: Buffer, accepted: Buffer, images?: string[], expected?: Record<string, string>) {
		if (!proposed.includes("!") && !proposed.includes("<")) return [];
		const installed: Record<string, string> = Object.create(null);
		const pictures = await proposalPictures(c, base, proposed, this.#options, images ?? (await inventory(c)).changedImages, accepted, installed, expected);
		if (Object.keys(installed).length) {
			c.installed = { ...c.installed, ...installed };
			this.#replace(c);
		}
		return pictures;
	}

	// A link in the owner's Markdown is never consent. Recover only the
	// images authorised for this copy, this proposal and this exact save.
	async #finishPictures(c: Copy, base: Buffer, proposed: Buffer, disk: Buffer, images?: string[]) {
		const pending = c.pendingPictures;
		if (!pending?.files || pending.copyHash !== hash(proposed) || pending.baseHash !== hash(base)) return [];
		if (pending.textHash !== hash(Buffer.from(plain(disk)))) return [];
		const pictures = await this.#install(c, base, proposed, disk, images, pending.files);
		delete c.pendingPictures;
		this.#replace(c);
		return pictures;
	}

	#working(c: Copy) {
		for (const copy of this.#writes.values()) if (copy.id === c.id) return true;
		return !!this.#options.activity?.(c.agentId).background;
	}

	#requireIdle(c: Copy) {
		if (this.#working(c)) throw new NodeError("busy", "A worker or process is still using the Review copy. Try again when it finishes.");
	}

	async #rebase(c: Copy, repo?: Checkout): Promise<{ copy: Copy; fingerprint: string }> {
		if (c.kind === "folder") {
			const current = repo ?? (await this.#checkout(c.path));
			return rebaseFolderCopy(c, current, {
				files: this.#options.files,
				policy: this.#options,
				continues: (copy, next) => this.#continues(copy, next),
				requireIdle: (copy) => this.#requireIdle(copy),
				replace: (copy) => this.#replace(copy),
				changed: (path) => this.#options.changed(path),
				branchWarning,
			});
		}
		const { base, proposed } = await this.#texts(c);
		const current = repo ?? (await this.#checkout(c.path));
		const switched = !(await this.#continues(c, current));
		if (switched) {
			if (!base.equals(proposed) || c.root !== current.root || c.common !== current.common) throw new NodeError("conflict", branchWarning);
		}
		const disk = await readText(c.path);
		if (switched || !disk.equals(base)) {
			this.#requireIdle(c);
		}
		if (switched) {
			// A worker can become active while the inventory is being read.
			const copy = await followBranch(c, current, disk, this.#options, () => this.#requireIdle(c));
			if (!disk.equals(base)) await this.#options.files.write(c.basePath, disk, { hash: hash(base) });
			this.#replace(copy);
			this.#options.changed(c.path);
			return { copy, fingerprint: hash(disk) };
		}
		const bytes = disk.equals(base) ? proposed : await this.#mergeDisk(c, base, proposed, disk);
		return { copy: c, fingerprint: hash(bytes) };
	}

	async #mergeDisk(c: Copy, base: Buffer, proposed: Buffer, disk: Buffer) {
		// If the app disappeared after its write, publish pictures named by the
		// saved Markdown before the rebase can forget which images were new.
		const pictures = await this.#finishPictures(c, base, proposed, disk);
		if (pictures.some((p) => p.issue)) return proposed;
		const [before, mine, theirs] = [plain(base), plain(disk), plain(proposed)];
		let merged: Buffer;
		if (holds(mine, before, theirs)) merged = disk;
		else if (holds(theirs, before, mine)) merged = proposed;
		else {
			// A lost reply may also have been for just one of several edits.
			const changes = [];
			for (const h of hunks(before, theirs)) {
				const state = editState(mine, before, applyChanges(before, [h]));
				if (state === "unclear") return proposed;
				if (state === "missing") changes.push(h);
			}
			const requested = applyChanges(before, changes);
			const parts = merge(before, mine, requested);
			if (conflictsIn(parts)) return proposed; // Keep the actual common ancestor for the app's outdated marks.
			const result = pick(parts, "mine");
			// The owner may have edited the inserted paragraph after saving
			// it. Never offer the original as a second paragraph beside it.
			if (!holds(result, before, requested)) return proposed;
			if (result === mine) merged = disk;
			else {
				const bom = proposed.toString().startsWith("\ufeff") ? "\ufeff" : "";
				merged = checkText(Buffer.from(bom + (proposed.includes("\r\n") ? result.replaceAll("\n", "\r\n") : result)));
			}
		}
		if (!merged.equals(proposed)) {
			this.#requireIdle(c);
			await this.#options.files.write(c.copyPath, merged, { hash: hash(proposed) });
		}
		await this.#options.files.write(c.basePath, disk, { hash: hash(base) });
		this.#options.changed(c.path);
		return merged;
	}

	async #settle(c: Copy) {
		const busy = () => c.phase !== "creating" && (this.#working(c) || this.#active.has(c.agentId) || this.#options.inUse(c.tree, c.agentId));
		if (busy()) return;
		if (!(await interruptedRemoval(c))) {
			const removing = (admin: string) => {
				if (busy()) return false;
				this.#replace({ ...c, admin, phase: "removing" });
				return true;
			};
			if (c.phase) {
				if (!(await removeCopy(c, undefined, removing))) return;
			} else if (c.kind === "folder") {
				await verifyCopy(c).catch(missing("The Review worktree or its Git record"));
				if (await folderHasChanges(c, this.#options)) return;
				if (!(await removeCopy(c, undefined, removing, false, async () => !(await folderHasChanges(c, this.#options))))) return;
			} else {
				const { base, proposed } = await this.#texts(c);
				if (!base.equals(proposed) || !(await removeCopy(c, base, removing))) return;
			}
		}
		this.#forget(c);
	}

	#forget(c: Copy) {
		this.#turnStart.delete(c.id);
		this.#watches.get(c.id)?.close();
		this.#watches.delete(c.id);
		this.#headWatches.get(c.id)?.close();
		this.#headWatches.delete(c.id);
		this.#save({ ...this.#state, copies: this.#state.copies.filter((other) => other.id !== c.id) });
		this.#options.changed(c.path);
	}

	async #checkTool(agentId: string, sessionId: string, call: Extract<ReviewCall, { kind: "tool" }>, grant: { id?: string }, name?: string) {
		const closed = "This Review copy is closed or no longer available. Start from the original.";
		const reviewFolder = /\/pika\/(?:worktrees\/)?review\/[a-f0-9-]{36}(?:\/|$)/i;
		const path = await this.#target(call.path);
		if (reviewFolder.test(call.path) && !reviewFolder.test(path)) return closed;
		if (this.#unreadable && markdown.test(path)) {
			const repo = await checkout(path, this.#options).catch(() => undefined);
			if (repo && (existsSync(reviewWorktreeParent(repo.common)) || existsSync(legacyReviewWorktreeParent(repo.common)))) {
				return registryWarning;
			}
		}
		const reviewed = await this.#findReviewed(path);
		if (reviewed) {
			return this.#run(reviewed.owner, async () => {
				const copy = await this.#prepare(reviewed.owner, { agentId, name, sessionId, turnId: call.turnId });
				if (reviewed.isFolder) {
					const rel = relative(reviewed.owner, path);
					const copyTarget = rel ? join(copy.copyPath, rel) : copy.copyPath;
					return `This folder is in Review. Work on the copy at ${copyTarget}; the owner accepts from there.`;
				}
				return `This document is in Review. Work on the copy at ${copy.copyPath}; the owner accepts from there.`;
			});
		}
		const receipt = this.#state.copies.find((c) => inside(path, dirname(c.tree)));
		if (!receipt) return reviewFolder.test(path) ? closed : undefined;
		return this.#run(receipt.path, async () => {
			const copy = this.#state.copies.find((c) => c.id === receipt.id);
			if (!copy || copy.phase) return closed;
			if (!inside(path, copy.tree)) return "Review keeps the base here. Edit the file inside the copy.";
			if (copy.agentId !== agentId || (copy.sessionId && copy.sessionId !== sessionId))
				return `This copy belongs to another conversation. Start from ${copy.path}.`;
			if (copy.kind === "folder") {
				if (inside(path, copy.copyPath)) {
					if (!this.#state.review.includes(copy.path)) return `This folder is now in Direct. Use ${copy.path}.`;
					const repo = await this.#checkout(copy.path);
					if (!sameCheckout(copy, repo)) await this.#rebase(copy, repo);
					else await verifyCopy(copy).catch(missing("The Review worktree or its Git record"));
				}
			} else if (path === copy.copyPath) {
				if (!this.#state.review.includes(copy.path)) return `This document is now in Direct. Use ${copy.path}.`;
				const repo = await this.#checkout(copy.path);
				if (!sameCheckout(copy, repo)) await this.#rebase(copy, repo);
				else await this.#texts(copy);
			}
			grant.id = copy.id;
			return;
		});
	}

	/** Membership is checked outside the queues. A Direct tool never waits for a checkout. */
	async call(agentId: string, sessionId: string, call: ReviewCall, name?: string): Promise<string | undefined> {
		if (call.kind === "written") {
			if (this.#writes.get(call.writeId)?.agentId === agentId) this.#writes.delete(call.writeId);
			return;
		}
		if (call.kind === "tool") {
			// Register before the first await. A timed-out caller can finish even
			// before the checkout does. Never put a returned grant back in the map.
			const grant: { agentId: string; id?: string } = { agentId };
			if (call.writeId) this.#writes.set(call.writeId, grant);
			try {
				return await this.#checkTool(agentId, sessionId, call, grant, name);
			} finally {
				if (call.writeId && !grant.id) this.#writes.delete(call.writeId);
			}
		}
		if (call.kind === "start") this.#active.add(agentId);
		else this.#active.delete(agentId);
		await this.#each(agentId, async (c) => {
			if (c.sessionId && c.sessionId !== sessionId) return;
			if (call.kind === "start" && this.#state.review.includes(c.path)) {
				// Read-only turns and our own rebase do not become the author of an existing suggestion.
				const { copy, fingerprint } = await this.#rebase(c);
				this.#turnStart.set(c.id, fingerprint);
				if (!c.sessionId || (name && name !== c.name)) this.#replace({ ...copy, sessionId, name: name ?? c.name });
			} else if (call.kind === "end") {
				const before = this.#turnStart.get(c.id);
				this.#turnStart.delete(c.id);
				if (before) {
					const after = c.kind === "folder" ? await folderCopyFingerprint(c) : hash(await readText(c.copyPath));
					if (after !== before) this.#replace({ ...c, turnId: call.turnId });
				}
				await this.#settle(c);
				this.#options.changed(c.path);
			}
		});
	}

	/** Recovery starts only after the daemon has bound its socket. */
	recover() {
		for (const agent of new Set(this.#state.copies.map((c) => c.agentId))) this.release(agent);
	}

	release(agentId: string) {
		this.#active.delete(agentId);
		// A terminated host cannot send its final tool results.
		if (!this.#options.activity?.(agentId).hostPid) {
			for (const [id, c] of this.#writes) if (c.agentId === agentId) this.#writes.delete(id);
		}
		void this.#each(agentId, async (c) => {
			this.#turnStart.delete(c.id);
			await this.#settle(c);
		}).catch((error) => this.#options.log(`Review: ${describe(error)}`));
	}

	request(request: Request<"review.set"> | (Request<"review.list"> & { path: string })): Promise<FileReview>;
	request(request: Request<"review.list"> & { path?: undefined }): Promise<{ documents: FileReview[] }>;
	request(request: Request<"review.list" | "review.set">): Promise<FileReview | { documents: FileReview[] }>;
	async request(request: Request<"review.list" | "review.set">) {
		try {
			if (request.type === "review.set" && request.change.kind === "reset") {
				if (!this.#unreadable) throw new NodeError("conflict", "Review records have already been restored.");
				assertAllowedNodePath(request.path, this.#options);
				const backup = this.#backup();
				this.#save(this.#state);
				this.#unreadable = false;
				this.#options.changed(request.path);
				return { ...(await this.#list(request.path)), backup };
			}
			if (this.#unreadable) throw new NodeError("io", registryWarning);
			if (request.path === undefined) {
				const paths = new Set([...this.#state.review, ...this.#state.copies.map((c) => c.path)]);
				const documents: FileReview[] = [];
				for (const path of paths) documents.push(await this.#run(path, () => this.#list(path)));
				return { documents };
			}
			assertAllowedNodePath(request.path, this.#options);
			const path =
				request.type === "review.set" && request.change.kind === "discard" && this.#state.copies.some((c) => c.path === request.path)
					? request.path
					: await this.#target(request.path);
			assertAllowedNodePath(path, this.#options);
			return await this.#run(path, () => this.#request(path, request));
		} catch (error) {
			throw new NodeError(asNodeError(error).code, describe(error));
		}
	}

	async #request(path: string, request: Request<"review.set" | "review.list">) {
		let pictureIssues: FileReview["pictureIssues"];
		if (request.type === "review.set") {
			const change = request.change;
			if (change.kind === "mode") {
				if (change.mode === "review") await this.#checkout(path, true);
				const review = this.#state.review.filter((p) => p !== path);
				if (change.mode === "review") review.push(path);
				this.#save({ ...this.#state, review });
			} else if (change.kind === "reset") {
				throw new NodeError("conflict", "Review is already running.");
			} else if (change.kind === "prepare") {
				await this.#prepare(path, { agentId: change.agentId, sessionId: change.sessionId });
			} else {
				const c = this.#state.copies.find((c) => c.path === path && c.id === change.proposalId);
				if (!c) throw new NodeError("conflict", "This proposal is no longer open.");
				if (change.kind === "discard") {
					let removed = false;
					if (change.remove) {
						const resident = this.#options.resident?.(c.tree);
						if (resident)
							throw new NodeError(
								"conflict",
								`Conversation “${resident}” uses this copy as its folder, even when idle or archived. To discard the copy, first delete that conversation.`,
							);
						const busy = () => this.#working(c) || this.#active.has(c.agentId) || this.#options.inUse(c.tree, c.agentId);
						if (busy()) throw new NodeError("conflict", "The agent is still using this copy. Try again when it finishes.");
						removed = await removeCopy(
							c,
							undefined,
							(admin) => {
								if (busy()) return false;
								this.#replace({ ...c, admin, phase: "removing" });
								return true;
							},
							true,
						).catch((error) => {
							if (asNodeError(error).code === "busy") throw error;
							this.#options.log("Review kept the folder: " + describe(error));
							return false;
						});
					}
					this.#forget(c);
					const result = await this.#list(path);
					if (!removed) result.retainedTree = c.tree;
					return result;
				}
				if (c.kind === "folder") {
					if (change.kind === "preparePictures") {
						throw new NodeError("unsupported", "Picture receipts are only used for single-file Markdown Review.");
					}
					const issues = await decideFolderFile(c, change, {
						files: this.#options.files,
						policy: this.#options,
						continues: async (copy) => this.#continues(copy, await this.#checkout(path)),
						replace: (copy) => this.#replace(copy),
						branchWarning,
					});
					if (issues.length) pictureIssues = issues.slice(0, 100);
					await this.#settle(c);
				} else {
					const { base, proposed } = await this.#texts(c);
					if (hash(base) !== change.baseHash || hash(proposed) !== change.copyHash) {
						throw new NodeError("conflict", "The proposal changed. Review the latest version.");
					}
					const bytes = checkText(Buffer.from(fromBase64Url(change.data)!));
					if (change.kind === "preparePictures") {
						if (!(await this.#continues(c, await this.#checkout(path)))) throw new NodeError("conflict", branchWarning);
						const disk = await readText(path);
						if (hash(disk) !== change.ownerHash || hash(Buffer.from(plain(disk))) === change.textHash) {
							throw new NodeError("conflict", "The saved file changed.");
						}
						const names = imageNames(c.root, c.path, bytes.toString());
						const selected = (await inventory(c)).changedImages.filter((name) => names.has(name));
						const files: Record<string, string> = Object.create(null);
						await proposalPictures(c, base, proposed, this.#options, selected, undefined, files);
						const { baseHash, copyHash, textHash } = change;
						this.#replace({ ...c, pendingPictures: { baseHash, copyHash, textHash, files } });
						return this.#list(path);
					}
					if (change.kind === "accept") {
						if (!(await this.#continues(c, await this.#checkout(path)))) throw new NodeError("conflict", branchWarning);
						const disk = await readText(path);
						if (hash(disk) !== change.savedHash) throw new NodeError("conflict", "The saved file changed.");
						// The hash identifies the saved file. Prove the selected edits are there as well.
						const state = editState(plain(disk), plain(base), plain(bytes));
						if (state === "unclear") throw new NodeError("conflict", "The saved words here have changed since the proposal. It is still open.");
						if (state === "missing") {
							throw new NodeError("conflict", "The saved file does not contain this edit. The proposal is still open.");
						}
						const pictures = await this.#install(c, base, proposed, bytes);
						pictureIssues = pictures.flatMap((p) => (p.issue ? [{ path: p.path, issue: p.issue }] : [])).slice(0, 100);
						if (pictures.length && !(await readText(path)).equals(disk)) throw new NodeError("conflict", "The saved file changed.");
						await this.#options.files.write(c.basePath, bytes, { hash: change.baseHash });
					} else {
						await this.#options.files.write(c.copyPath, bytes, { hash: change.copyHash });
					}
					if (c.pendingPictures) {
						delete c.pendingPictures;
						this.#replace(c);
					}
					await this.#settle(c);
				}
			}
			this.#options.changed(path);
		}
		const result = await this.#list(path);
		if (pictureIssues?.length) result.pictureIssues = pictureIssues;
		return result;
	}

	async #list(path: string): Promise<FileReview> {
		const result: FileReview = { path, mode: this.#state.review.includes(path) ? "review" : "direct", proposals: [] };
		const hasCopies = this.#state.copies.some((c) => c.path === path);
		const repo = await this.#checkout(path, !hasCopies).catch((error) => {
			result.issue = describe(error);
		});
		for (const c of this.#state.copies.filter((c) => c.path === path)) {
			const { id, agentId, name, sessionId, turnId, tree, copyPath, basePath, createdAt } = c;
			const item: FileProposal = {
				id,
				agentId,
				name,
				sessionId,
				turnId,
				tree,
				copyPath,
				basePath,
				createdAt,
				updatedAt: c.updatedAt,
				state: "open",
			};
			try {
				if (c.kind === "folder") {
					item.kind = "folder";
					await verifyCopy(c).catch(missing("The Review worktree or its Git record"));
					const { otherFiles, otherFileCount, headChanged } = await inventory(c);
					if (otherFileCount) {
						item.otherFiles = otherFiles;
						item.otherFileCount = otherFileCount;
					}
					if (headChanged) item.headChanged = true;
					const { files, latestMtimeMs } = await scanFolderDiff(c, this.#options);
					item.files = files;
					if (otherFiles.length && files.length) {
						const { pictures, cleanPaths } = await folderProposalPictures(c, files, otherFiles, this.#options);
						if (pictures.length) {
							item.pictureReceipts = true;
							item.pictures = pictures.slice(0, 100);
							if (cleanPaths.size > 0) {
								item.otherFileCount = Math.max(0, (item.otherFileCount ?? 0) - cleanPaths.size);
								item.otherFiles = item.otherFiles?.filter((name) => !cleanPaths.has(name));
							}
						}
					}
					if (files.length === 0 && !item.headChanged && !item.otherFileCount && !item.pictures?.length) {
						item.state = "settled";
					}
					item.updatedAt = Math.max(c.updatedAt, latestMtimeMs);
					const active = repo && !c.phase && (await this.#continues(c, repo));
					if (!this.#watches.has(id)) this.#watch(c);
					if (c.phase) item.issue = "Review was interrupted. Check the files and discard the record to start again.";
					else if (!active) item.issue = result.issue ?? branchWarning;
				} else {
					const { base, proposed, images } = await this.#texts(c, item);
					const active = repo && !c.phase && (await this.#continues(c, repo));
					if (active && c.pendingPictures && images.length && !base.equals(proposed)) {
						await this.#finishPictures(c, base, proposed, await readText(path), images);
					}
					if (base.equals(proposed)) {
						if (!item.headChanged && !item.otherFiles?.length) item.state = "settled";
					} else {
						const pictures = await proposalPictures(c, base, proposed, this.#options, images);
						if (pictures.length) {
							item.pictureReceipts = true;
							item.pictures = pictures.slice(0, 100);
							item.otherFileCount = Math.max(0, (item.otherFileCount ?? 0) - item.pictures.length);
							const names = new Set(item.pictures.map((p) => p.path));
							item.otherFiles = item.otherFiles?.filter((path) => !names.has(path));
						}
					}
					item.updatedAt = Math.max(c.updatedAt, Math.floor((await stat(copyPath)).mtimeMs));
					if (!this.#watches.has(id)) this.#watch(c);
					if (c.phase) item.issue = "Review was interrupted. Check the files and discard the record to start again.";
					else if (!active) item.issue = result.issue ?? branchWarning;
				}
			} catch (error) {
				item.issue = describe(error);
			}
			result.proposals.push(item);
		}
		return result;
	}
}
