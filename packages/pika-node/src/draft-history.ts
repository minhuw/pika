/**
 * Ephemeral post-HEAD draft snapshots for local file history.
 *
 * At or before `HEAD`, history belongs to Git (read-only `git.log` / `fs.gitShow`). Uncommitted edits since `HEAD`
 * are kept here as a tiny bounded ring keyed to `(canonicalPath, headCommit)`: once `HEAD` moves (a commit or a
 * branch switch), every previous draft for that file is discarded immediately. Non-Git files (`headCommit === null`)
 * use the same bounded ring. Storage lives only under `$PIKA_NODE_HOME/draft-history`, never inside a user's repo.
 */
import { constants } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	LIMITS,
	utf8Length,
	type DraftEntry,
	type DraftListResult,
	type DraftReadResult,
	type DraftSnapshotResult,
} from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";

/** Discriminated Git HEAD probe: only `none` may purge or create `null`-keyed drafts; `error` fails closed. */
export type DraftHead =
	| { kind: "commit"; sha: string; blobSha256?: string }
	| { kind: "none" }
	| { kind: "error"; message: string };

export interface DraftHistoryLimits {
	maxStoreBytes: number;
	maxTrackedFiles: number;
	maxDraftsPerFile: number;
}

export interface DraftHistoryOptions {
	/** Node-owned draft store root (`$PIKA_NODE_HOME/draft-history`). */
	dir: string;
	/** Resolves the file's current `HEAD`, optionally with its `HEAD` blob SHA-256. */
	headOf: (realPath: string, withBlob: boolean) => Promise<DraftHead>;
	log?: (line: string) => void;
	/** Optional bounded-store overrides (defaults from `LIMITS`; tests use smaller caps). */
	limits?: Partial<DraftHistoryLimits>;
}

interface FileMeta {
	version: 1;
	path: string;
	headCommit: string | null;
	updatedAt: number;
	drafts: DraftEntry[];
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Fixed per-draft and per-tracked-file accounting so zero-byte drafts and metadata stay bounded. */
const DRAFT_ENTRY_OVERHEAD_BYTES = 512;
const FILE_META_OVERHEAD_BYTES = 1024;
const MAX_REPLY_ID_PLACEHOLDER = "x".repeat(64);

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const pathHash = (realPath: string): string => createHash("sha256").update(realPath, "utf8").digest("hex");
const cleanText = (value: string, max: number): string => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, max);
const draftCost = (draft: DraftEntry): number => draft.size + DRAFT_ENTRY_OVERHEAD_BYTES;
const fileCost = (drafts: readonly DraftEntry[]): number => FILE_META_OVERHEAD_BYTES + drafts.reduce((sum, draft) => sum + draftCost(draft), 0);

/** Exact worst-case serialized `fs.draftRead` reply size for the given content and metadata. */
function draftReadReplyBytes(content: string, timestamp: number, sha256Hex: string, summary?: string, actor?: string): number {
	return utf8Length(JSON.stringify({
		type: "reply",
		id: MAX_REPLY_ID_PLACEHOLDER,
		result: {
			content,
			timestamp,
			sha256: sha256Hex,
			...(summary !== undefined ? { summary } : {}),
			...(actor !== undefined ? { actor } : {}),
		},
	}));
}

function entryOf(draft: DraftEntry): DraftEntry {
	return {
		id: draft.id,
		timestamp: draft.timestamp,
		size: draft.size,
		sha256: draft.sha256,
		...(draft.summary !== undefined ? { summary: draft.summary } : {}),
		...(draft.actor !== undefined ? { actor: draft.actor } : {}),
	};
}

function validDraft(value: unknown): value is DraftEntry {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const draft = value as Record<string, unknown>;
	if (typeof draft.id !== "string" || !HEX16.test(draft.id)) return false;
	if (typeof draft.timestamp !== "number" || !Number.isSafeInteger(draft.timestamp) || draft.timestamp < 0) return false;
	if (typeof draft.size !== "number" || !Number.isSafeInteger(draft.size) || draft.size < 0 || draft.size > LIMITS.maxDraftSnapshotBytes) return false;
	if (typeof draft.sha256 !== "string" || !HEX64.test(draft.sha256)) return false;
	if (draft.summary !== undefined && (typeof draft.summary !== "string" || draft.summary.length > 200)) return false;
	if (draft.actor !== undefined && (typeof draft.actor !== "string" || draft.actor.length > 120)) return false;
	return true;
}

function parseMeta(raw: Buffer): FileMeta | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw.toString("utf8"));
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const meta = value as Record<string, unknown>;
	if (meta.version !== 1 || typeof meta.path !== "string" || !meta.path.startsWith("/")) return undefined;
	if (meta.headCommit !== null && (typeof meta.headCommit !== "string" || !COMMIT.test(meta.headCommit))) return undefined;
	if (typeof meta.updatedAt !== "number" || !Number.isSafeInteger(meta.updatedAt) || meta.updatedAt < 0) return undefined;
	if (!Array.isArray(meta.drafts) || meta.drafts.length > LIMITS.maxDraftSnapshotsPerFile) return undefined;
	const drafts: DraftEntry[] = [];
	const ids = new Set<string>();
	for (const item of meta.drafts) {
		if (!validDraft(item) || ids.has(item.id)) return undefined;
		ids.add(item.id);
		drafts.push(entryOf(item));
	}
	return { version: 1, path: meta.path, headCommit: meta.headCommit as string | null, updatedAt: meta.updatedAt, drafts };
}

/** Opens a node-owned store file without following symbolic links. */
async function readNoFollow(path: string): Promise<Buffer | undefined> {
	let handle;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP") throw new NodeError("permission_denied", `draft store path is a symbolic link: ${path}`);
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new NodeError("io", `draft store path is not a regular file: ${path}`);
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}

async function writeMeta(fileDir: string, meta: FileMeta): Promise<void> {
	const temporary = join(fileDir, `.meta.${randomBytes(6).toString("hex")}.tmp`);
	await writeFile(temporary, JSON.stringify(meta), { flag: "wx", mode: 0o600 });
	await rename(temporary, join(fileDir, "meta.json"));
}

export class DraftHistory {
	#options: DraftHistoryOptions;
	#limits: DraftHistoryLimits;
	#queue: Promise<unknown> = Promise.resolve();
	#lastUpdatedAt = 0;

	constructor(options: DraftHistoryOptions) {
		this.#options = options;
		this.#limits = {
			maxStoreBytes: Math.max(
				FILE_META_OVERHEAD_BYTES + DRAFT_ENTRY_OVERHEAD_BYTES,
				Math.floor(options.limits?.maxStoreBytes ?? LIMITS.maxDraftStoreBytes),
			),
			maxTrackedFiles: Math.max(1, Math.floor(options.limits?.maxTrackedFiles ?? LIMITS.maxDraftTrackedFiles)),
			maxDraftsPerFile: Math.max(1, Math.floor(options.limits?.maxDraftsPerFile ?? LIMITS.maxDraftSnapshotsPerFile)),
		};
	}

	/** Serializes store mutations so dedup, purge, and bounded eviction never interleave. */
	#serial<T>(run: () => Promise<T>): Promise<T> {
		const next = this.#queue.then(run, run);
		this.#queue = next.then(() => undefined, () => undefined);
		return next;
	}

	/** Resolves the file's current `HEAD`; a transient Git error fails closed before any store mutation. */
	async #headOf(realPath: string, withBlob: boolean): Promise<{ headCommit: string | null; blobSha256?: string }> {
		const head = await this.#options.headOf(realPath, withBlob);
		if (head.kind === "error") throw new NodeError("io", head.message);
		if (head.kind === "none") return { headCommit: null };
		return { headCommit: head.sha, ...(head.blobSha256 !== undefined ? { blobSha256: head.blobSha256 } : {}) };
	}

	/** Loads this file's metadata and immediately purges it when `HEAD` no longer matches. */
	async #load(realPath: string, headCommit: string | null): Promise<{ fileDir: string; meta: FileMeta | undefined }> {
		const fileDir = join(this.#options.dir, pathHash(realPath));
		const raw = await readNoFollow(join(fileDir, "meta.json"));
		if (!raw) {
			// No valid metadata: drop any orphaned blobs or temp files left by an interrupted write.
			await rm(fileDir, { recursive: true, force: true }).catch(() => {});
			return { fileDir, meta: undefined };
		}
		const meta = parseMeta(raw);
		if (!meta || meta.path !== realPath) {
			this.#options.log?.(`draft history: discarded damaged store for ${realPath}`);
			await rm(fileDir, { recursive: true, force: true });
			return { fileDir, meta: undefined };
		}
		if (meta.headCommit !== headCommit) {
			// `HEAD` moved (commit, branch switch, or repository change): discard every old draft immediately.
			await rm(fileDir, { recursive: true, force: true });
			return { fileDir, meta: undefined };
		}
		return { fileDir, meta };
	}

	async list(realPath: string): Promise<DraftListResult> {
		return this.#serial(async () => {
			const { headCommit } = await this.#headOf(realPath, false);
			const { meta } = await this.#load(realPath, headCommit);
			return { headCommit, drafts: meta ? meta.drafts.map(entryOf) : [] };
		});
	}

	async snapshot(
		realPath: string,
		content: Buffer,
		summary?: string,
		actor?: string,
		maxReplyBytes?: number,
	): Promise<DraftSnapshotResult> {
		return this.#serial(async () => {
			if (content.length > LIMITS.maxDraftSnapshotBytes) {
				throw new NodeError("too_large", `draft snapshot is over ${LIMITS.maxDraftSnapshotBytes} bytes`);
			}
			const head = await this.#headOf(realPath, true);
			const headCommit = head.headCommit;
			const { fileDir, meta: existing } = await this.#load(realPath, headCommit);
			const digest = sha256(content);
			const contentText = content.toString("utf8");
			const newest = existing?.drafts[0];
			if (newest && newest.sha256 === digest) {
				if (maxReplyBytes !== undefined && draftReadReplyBytes(contentText, newest.timestamp, digest, newest.summary, newest.actor) > maxReplyBytes) {
					throw new NodeError("too_large", "draft snapshot reply does not fit one frame");
				}
				return { recorded: false, headCommit, draft: entryOf(newest) };
			}
			if (head.blobSha256 !== undefined && head.blobSha256 === digest) {
				return { recorded: false, headCommit };
			}
			const timestamp = Math.max(Date.now(), this.#lastUpdatedAt + 1);
			this.#lastUpdatedAt = timestamp;
			const safeSummary = summary !== undefined ? cleanText(summary, 200) : undefined;
			const safeActor = actor !== undefined ? cleanText(actor, 120) : undefined;
			if (maxReplyBytes !== undefined && draftReadReplyBytes(contentText, timestamp, digest, safeSummary, safeActor) > maxReplyBytes) {
				throw new NodeError("too_large", "draft snapshot reply does not fit one frame");
			}
			const draft: DraftEntry = {
				id: randomBytes(8).toString("hex"),
				timestamp,
				size: content.length,
				sha256: digest,
				...(safeSummary !== undefined ? { summary: safeSummary } : {}),
				...(safeActor !== undefined ? { actor: safeActor } : {}),
			};
			const kept: DraftEntry[] = [];
			let bytes = FILE_META_OVERHEAD_BYTES;
			for (const item of [draft, ...(existing?.drafts ?? [])]) {
				if (kept.length >= this.#limits.maxDraftsPerFile) break;
				const cost = draftCost(item);
				if (bytes + cost > this.#limits.maxStoreBytes) {
					if (kept.length === 0) throw new NodeError("too_large", "draft snapshot does not fit the draft store budget");
					break;
				}
				kept.push(item);
				bytes += cost;
			}
			const meta: FileMeta = { version: 1, path: realPath, headCommit, updatedAt: timestamp, drafts: kept };
			await mkdir(fileDir, { recursive: true, mode: 0o700 });
			const temporary = join(fileDir, `.${draft.id}.${randomBytes(6).toString("hex")}.tmp`);
			await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
			await rename(temporary, join(fileDir, `${draft.id}.bin`));
			await writeMeta(fileDir, meta);
			await this.#cleanupDir(fileDir, new Set(kept.map(item => item.id)));
			await this.#enforceGlobalCap(fileDir);
			return { recorded: true, headCommit, draft: entryOf(draft) };
		});
	}

	async read(realPath: string, draftId: string, maxReplyBytes?: number): Promise<DraftReadResult> {
		return this.#serial(async () => {
			const { headCommit } = await this.#headOf(realPath, false);
			const { fileDir, meta } = await this.#load(realPath, headCommit);
			const draft = meta?.drafts.find(item => item.id === draftId);
			if (!draft) throw new NodeError("not_found", `no draft ${draftId}`);
			const raw = await readNoFollow(join(fileDir, `${draft.id}.bin`));
			if (!raw) throw new NodeError("not_found", `no draft ${draftId}`);
			if (raw.length !== draft.size || sha256(raw) !== draft.sha256) {
				throw new NodeError("io", `draft ${draftId} is damaged`);
			}
			const content = raw.toString("utf8");
			if (maxReplyBytes !== undefined && draftReadReplyBytes(content, draft.timestamp, draft.sha256, draft.summary, draft.actor) > maxReplyBytes) {
				throw new NodeError("too_large", `draft ${draftId} reply does not fit one frame`);
			}
			return {
				content,
				timestamp: draft.timestamp,
				sha256: draft.sha256,
				...(draft.summary !== undefined ? { summary: draft.summary } : {}),
				...(draft.actor !== undefined ? { actor: draft.actor } : {}),
			};
		});
	}

	/** Removes trimmed/leftover blobs and temp files from this file's store directory. */
	async #cleanupDir(fileDir: string, keepIds: Set<string>): Promise<void> {
		let names: string[];
		try {
			names = await readdir(fileDir);
		} catch {
			return;
		}
		for (const name of names) {
			if (name === "meta.json") continue;
			if (name.endsWith(".bin") && keepIds.has(name.slice(0, -4))) continue;
			await rm(join(fileDir, name), { force: true }).catch(() => {});
		}
	}

	/**
	 * Evicts whole oldest files when the node-wide draft store exceeds `maxStoreBytes` (counting blob bytes plus
	 * fixed per-draft and per-file metadata overhead) or `maxTrackedFiles`, and drops orphan/corrupt directories.
	 */
	async #enforceGlobalCap(currentDir: string): Promise<void> {
		let dirents;
		try {
			dirents = await readdir(this.#options.dir, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const files: { dir: string; meta: FileMeta; cost: number }[] = [];
		for (const dirent of dirents) {
			if (!dirent.isDirectory() || !HEX64.test(dirent.name)) continue;
			const dir = join(this.#options.dir, dirent.name);
			let raw: Buffer | undefined;
			try {
				raw = await readNoFollow(join(dir, "meta.json"));
			} catch {
				continue;
			}
			const meta = raw ? parseMeta(raw) : undefined;
			if (!meta) {
				await rm(dir, { recursive: true, force: true }).catch(() => {});
				continue;
			}
			files.push({ dir, meta, cost: fileCost(meta.drafts) });
		}
		let total = files.reduce((sum, file) => sum + file.cost, 0);
		let remaining = [...files];
		const over = (): boolean => total > this.#limits.maxStoreBytes || remaining.length > this.#limits.maxTrackedFiles;
		if (!over()) return;
		remaining.sort((a, b) => a.meta.updatedAt - b.meta.updatedAt || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
		for (const file of remaining) {
			if (!over()) break;
			if (file.dir === currentDir) continue;
			await rm(file.dir, { recursive: true, force: true });
			total -= file.cost;
			remaining = remaining.filter(item => item.dir !== file.dir);
		}
		if (!over()) return;
		// Only the just-written file can remain over budget: trim its oldest drafts.
		const current = remaining.find(file => file.dir === currentDir);
		if (!current) return;
		const kept: DraftEntry[] = [];
		let bytes = FILE_META_OVERHEAD_BYTES;
		for (const item of current.meta.drafts) {
			const cost = draftCost(item);
			if (bytes + cost > this.#limits.maxStoreBytes) break;
			kept.push(item);
			bytes += cost;
		}
		current.meta.drafts = kept;
		current.meta.updatedAt = Date.now();
		await writeMeta(currentDir, current.meta);
		await this.#cleanupDir(currentDir, new Set(kept.map(item => item.id)));
	}
}
