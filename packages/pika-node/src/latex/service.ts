/** Compiles LaTeX documents for connected clients: one working directory per document, one compilation of it at a time. */
import { createHash } from "node:crypto";
import { constants, existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { fromBase64Url, LATEX_LIMITS, type LatexCompileResult, type LatexFile, type LatexOutput, type LatexOverlay, type LatexStatusResult, type Request, toBase64Url } from "@pika/protocol/protocol";
import type { Peer } from "../daemon.ts";
import { NodeError } from "../errors.ts";
import type { PathPolicyOptions } from "../store.ts";
import { confine, confinementProblem, SEALED_BUNDLE_URL } from "./confine.ts";
import { METADATA_MARK, readDiagnostics } from "./diagnostics.ts";
import {
	collectFolder,
	type FolderCachedFile,
	isForbiddenConfigPath,
	isSafeRelPath,
	mergeDiagnostics,
	rescueMissingFiles,
	skippedDiagnostics,
	validateFolderOverlays,
	validateFolderRoot,
} from "./folder.ts";
import { type RunResult, runLimited } from "./run.ts";
import { canonicalPath, PINS, type Pins, Toolchain } from "./toolchain.ts";

const MiB = 1024 * 1024;
const LIMITS = { cpuSeconds: 120, fileBytes: 100 * MiB, memoryBytes: 2048 * MiB };
const RUN_MS = 120_000;
/** With all package fetches. */
const TOTAL_MS = 15 * 60_000;
const MAX_FETCHES = 300;
const MAX_ENGINES = 2;
/** Documents whose files stay on this machine; the one unused for longest goes first. */
const KEPT_DOCUMENTS = 20;
/** Recent output files kept per document so another window finishing right after never deletes a PDF still being read. */
const KEPT_OUTPUTS = 12;
/** Keep recently uploaded blobs briefly so one window's compile never deletes a blob another window just uploaded. */
const BLOB_GRACE_MS = 60_000;
const PENDING_UPLOAD_BYTES = 64 * MiB;
const UPLOAD_IDLE_MS = 60_000;
const MAX_RESCUE_PASSES = 5;
const MAX_RESCUED_FILES = 50;
const MAX_REPORTED_SKIPPED = 200;
/** Maximum single-pass `-r 0` iterations when settling a BibTeX document whose intermediates already exist. */
const MAX_SETTLE_PASSES = 3;

/**
 * Newer LaTeX has `\DocumentMetadata`, the pinned packages do not. Stands on the first line of the main file, so that no
 * line number changes, and does nothing once the packages know the command. Only in the working copy.
 */
const METADATA_SHIM = `\\ifdefined\\DocumentMetadata\\else\\long\\def\\DocumentMetadata#1{\\immediate\\write-1{${METADATA_MARK}}}\\fi `;

export interface LatexServiceOptions {
	/** Working directories, `$PIKA_NODE_HOME/latex`. */
	directory: string;
	/** `$PIKA_NODE_HOME/tools/tectonic`. */
	toolsDirectory: string;
	/** Path deny policy (`$PIKA_NODE_HOME` / `~/.pi/agent`) enforced by `latex.compileFolder`. */
	pathPolicy?: PathPolicyOptions;
	log: (line: string) => void;
	pins?: Pins;
	fetchFn?: typeof fetch;
	/** Tests replace these two where the system cannot confine. */
	launch?: typeof confine;
	probe?: (program: string, cacheDir: string) => Promise<string | undefined>;
}

type DoneResult = Extract<LatexCompileResult, { state: "done" }>;
interface Waiter {
	readonly askerKey: string;
	readonly peer: Peer;
	readonly seq: number;
	resolve(result: LatexCompileResult): void;
	reject(error: unknown): void;
}
interface QueuedJob {
	readonly kind: "files" | "folder";
	readonly key: string;
	readonly fullKey: string;
	readonly quick: boolean;
	readonly waiters: Map<string, Waiter[]>;
	readonly blobHashes?: ReadonlySet<string>;
	readonly run: (job: ActiveJob) => Promise<LatexCompileResult>;
}
interface ActiveJob extends QueuedJob {
	readonly abort: AbortController;
	/** Checks non-overlaid disk files captured by `collectFolder` so another window never shares a stale disk snapshot. */
	diskFresh?: () => Promise<boolean>;
	done: boolean;
}
interface DocumentQueue {
	running: ActiveJob | undefined;
	readonly queue: QueuedJob[];
	/** Per-asker monotonic sequence so an older call of the same asker whose async checks finish late never supersedes a newer one. */
	readonly latestSeq: Map<string, number>;
	pumping: Promise<void> | undefined;
}
interface Upload {
	chunks: Uint8Array[];
	received: number;
	idle: NodeJS.Timeout;
}

interface PlacedEntry {
	hash: string;
	ino: bigint;
	size: number;
	mtimeNs: bigint;
	ctimeNs: bigint;
	text?: string;
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const MAX_FAILURE_OUTPUT_CHARS = 800;

/** Extracts Rust panic context or trailing engine lines from `run.output` for an unnamed non-zero exit. */
function failureContext(output: string): string {
	const lines = output
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line.trim().length > 0);
	if (lines.length === 0) return "";
	const panicIdx = lines.findLastIndex((line) => /panicked at\b/i.test(line));
	const slice = panicIdx >= 0 ? lines.slice(panicIdx) : lines.slice(-8);
	const joined = slice.join("\n").trim();
	if (joined.length <= MAX_FAILURE_OUTPUT_CHARS) return joined;
	return panicIdx >= 0 ? `${joined.slice(0, MAX_FAILURE_OUTPUT_CHARS - 1)}…` : `…${joined.slice(-(MAX_FAILURE_OUTPUT_CHARS - 1))}`;
}

/** Preserves engine stdout/stderr alongside a partial `.log` file on non-zero or stopped runs. */
function collectLog(log: string, output: string, failedRun: boolean): string {
	const max = LATEX_LIMITS.logChars;
	if (!failedRun) return (log || output).slice(-max);
	const trimmedLog = log.trimEnd();
	const trimmedOut = output.trim();
	if (!trimmedLog) return trimmedOut.slice(-max);
	if (!trimmedOut) return trimmedLog.slice(-max);
	const sep = "\n\n--- engine output ---\n";
	const outBudget = Math.min(trimmedOut.length, Math.floor(max / 2));
	const outPart = trimmedOut.slice(-outBudget);
	const logBudget = max - sep.length - outPart.length;
	const logPart = logBudget > 0 ? trimmedLog.slice(-logBudget) : "";
	return (logPart ? `${logPart}${sep}${outPart}` : outPart).slice(-max);
}

/** Never through a link, whatever the engine may have left there. */
async function readRegular(path: string, maxBytes: number): Promise<Buffer | undefined> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new NodeError("io", `${path} is not a file`);
		if (info.size > maxBytes) throw new NodeError("too_large", `the output is larger than ${maxBytes} bytes`);
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}

export class LatexService {
	readonly #options: LatexServiceOptions;
	readonly #toolchain: Toolchain;
	readonly #docs = new Map<string, DocumentQueue>();
	readonly #peerIds = new WeakMap<Peer, number>();
	#nextPeerId = 0;
	#nextRequest = 0;
	readonly #uploads = new Map<Peer, Map<string, Upload>>();
	readonly #waiting: (() => void)[] = [];
	/** Stat-keyed file hash cache for `collectFolder` so unchanged figures/chapters aren't re-hashed every keystroke. */
	readonly #folderHashCache = new Map<string, FolderCachedFile>();
	/** Per-document cache of files already placed in `work/` so unchanged files skip triple-reading blobs + work. */
	readonly #placed = new Map<string, { main: string; shim: boolean; files: Map<string, PlacedEntry> }>();
	#engines = 0;
	#installing: Promise<void> | undefined;
	#probingCount = 0;
	#preparingCount = 0;
	#gcClearing = false;
	readonly #closing = new AbortController();
	#confined = false;
	#disposed = false;

	constructor(options: LatexServiceOptions) {
		const directory = canonicalPath(options.directory);
		const toolsDirectory = canonicalPath(options.toolsDirectory);
		this.#options = { ...options, directory, toolsDirectory };
		this.#toolchain = new Toolchain({
			directory: toolsDirectory,
			log: options.log,
			...(options.pins && { pins: options.pins }),
			...(options.fetchFn && { fetchFn: options.fetchFn }),
			...(options.launch && { launch: options.launch }),
		});
	}

	get active(): boolean {
		for (const doc of this.#docs.values()) {
			if ((doc.running && doc.running.waiters.size > 0) || doc.queue.length > 0) return true;
		}
		return false;
	}

	/** Returns true while any compile, queue, upload, install, confinement probe, or GC clear is active. */
	isBusyForGc(): boolean {
		if (
			this.#gcClearing ||
			this.#engines > 0 ||
			this.#installing !== undefined ||
			this.#toolchain.isInstalling ||
			this.#probingCount > 0 ||
			this.#preparingCount > 0
		) {
			return true;
		}
		for (const uploads of this.#uploads.values()) {
			if (uploads.size > 0) return true;
		}
		for (const doc of this.#docs.values()) {
			if (doc.running !== undefined || doc.pumping !== undefined || doc.queue.length > 0) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Safely clears the Tectonic toolchain cache (or a specific subdirectory inside it) for GC when idle.
	 * Rejects concurrent LaTeX entry points while clearing and resets in-memory confinement/index caches.
	 */
	async clearCacheForGc(targetDir?: string): Promise<{ removed: boolean; reason?: "process" }> {
		if (this.isBusyForGc()) return { removed: false, reason: "process" };
		this.#gcClearing = true;
		const resetInMemoryState = () => {
			this.#confined = false;
			this.#toolchain.resetCacheState();
			this.#placed.clear();
			this.#folderHashCache.clear();
		};
		try {
			let tectonicRoot: string;
			try {
				tectonicRoot = realpathSync(this.#options.toolsDirectory);
			} catch (error) {
				if (isMissing(error)) {
					resetInMemoryState();
					return { removed: false };
				}
				throw error;
			}
			const rootPrefix = tectonicRoot.endsWith(sep) ? tectonicRoot : `${tectonicRoot}${sep}`;
			const isStrictlyInside = (candidate: string): boolean => candidate !== tectonicRoot && candidate.startsWith(rootPrefix);

			if (targetDir !== undefined) {
				let targetStat;
				try {
					targetStat = await lstat(targetDir);
				} catch (error) {
					if (isMissing(error)) {
						if (!isStrictlyInside(canonicalPath(targetDir))) {
							throw new NodeError("invalid", `LaTeX cache target is outside tectonic root: ${targetDir}`);
						}
						resetInMemoryState();
						return { removed: false };
					}
					throw error;
				}
				if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
					throw new NodeError("invalid", `LaTeX cache target must be a real directory: ${targetDir}`);
				}
				const realTarget = await realpath(targetDir);
				if (!isStrictlyInside(realTarget)) {
					throw new NodeError("invalid", `LaTeX cache target must be strictly inside tectonic root: ${targetDir}`);
				}
				try {
					await rm(realTarget, { recursive: true, force: false });
				} finally {
					resetInMemoryState();
				}
				return { removed: true };
			}

			const entries = await readdir(tectonicRoot);
			let removedAny = false;
			try {
				for (const name of entries) {
					const entryPath = join(tectonicRoot, name);
					let entryStat;
					try {
						entryStat = await lstat(entryPath);
					} catch (error) {
						if (isMissing(error)) continue;
						throw error;
					}
					if (entryStat.isSymbolicLink()) continue;
					const realEntry = await realpath(entryPath);
					if (!isStrictlyInside(realEntry)) continue;
					await rm(realEntry, { recursive: true, force: false });
					removedAny = true;
				}
			} finally {
				resetInMemoryState();
			}
			return { removed: removedAny };
		} finally {
			this.#gcClearing = false;
		}
	}

	async request(peer: Peer, request: Request<"latex.status" | "latex.put" | "latex.compile" | "latex.compileFolder" | "latex.read">): Promise<object> {
		if (this.#disposed) throw new NodeError("unsupported", "this node is shutting down");
		if (this.#gcClearing) throw new NodeError("busy", "LaTeX cache is currently being cleared");
		switch (request.type) {
			case "latex.status":
				return this.status();
			case "latex.put":
				return this.#put(peer, request);
			case "latex.compile":
				return this.#compile(peer, request.document, request.main, request.files, request.quick === true, request.client);
			case "latex.compileFolder":
				return this.#compileFolder(peer, request.document, request.root, request.main, request.overlays ?? [], request.quick === true, request.client);
			case "latex.read":
				return this.#read(request.document, request.hash, request.offset);
		}
	}

	async status(): Promise<LatexStatusResult> {
		if (this.#gcClearing) throw new NodeError("busy", "LaTeX cache is currently being cleared");
		const engine = `Tectonic ${(this.#options.pins ?? PINS).version}`;
		const reason = await this.#problem();
		if (reason) return { state: "unavailable", reason, engine };
		return { state: this.#toolchain.installed ? "ready" : this.#installing ? "installing" : "absent", engine };
	}

	/** Why nothing can be compiled here. Without confinement a document could read every file of the owner. */
	async #problem(): Promise<string | undefined> {
		if (this.#gcClearing) throw new NodeError("busy", "LaTeX cache is currently being cleared");
		if (!this.#toolchain.supported) return `LaTeX is not available for ${process.platform} ${process.arch}.`;
		if (this.#confined) return undefined;
		const probe = this.#options.probe ?? confinementProblem;
		let problem: string | undefined;
		this.#probingCount++;
		try {
			if (this.#toolchain.installed) {
				await this.#toolchain.ensureFontsConf();
				problem = await probe(this.#toolchain.program, this.#toolchain.cacheDir);
				this.#confined = !problem;
			} else if (!this.#options.probe && process.platform === "linux") {
				problem = existsSync("/usr/bin/bwrap") ? undefined : "Bubblewrap (/usr/bin/bwrap) is not installed";
			} else {
				// Before anything is downloaded, with a program that every Mac has.
				await mkdir(this.#options.directory, { recursive: true, mode: 0o700 });
				problem = await probe("/usr/bin/true", "/private/var/empty");
			}
		} finally {
			this.#probingCount--;
		}
		return problem && `Documents cannot be compiled safely on this machine: ${problem}`;
	}

	#home(document: string): string {
		return join(this.#options.directory, sha256(document).slice(0, 32));
	}

	#peerId(peer: Peer): number {
		let id = this.#peerIds.get(peer);
		if (id === undefined) {
			id = ++this.#nextPeerId;
			this.#peerIds.set(peer, id);
		}
		return id;
	}

	#askerKey(peer: Peer, client?: string): string {
		const pid = this.#peerId(peer);
		return client ? `${pid}:${client}` : `${pid}`;
	}

	#doc(document: string): DocumentQueue {
		let state = this.#docs.get(document);
		if (!state) {
			state = { running: undefined, queue: [], latestSeq: new Map(), pumping: undefined };
			this.#docs.set(document, state);
		}
		return state;
	}

	#pruneDoc(document: string, doc: DocumentQueue): void {
		if (!doc.running && doc.queue.length === 0 && doc.latestSeq.size === 0 && !doc.pumping && this.#docs.get(document) === doc) {
			this.#docs.delete(document);
		}
	}

	#addWaiter(job: QueuedJob, waiter: Waiter): void {
		let list = job.waiters.get(waiter.askerKey);
		if (!list) job.waiters.set(waiter.askerKey, (list = []));
		list.push(waiter);
	}

	#supersedeAsker(doc: DocumentQueue, askerKey: string, keepRunning = false): void {
		if (!keepRunning && doc.running) {
			const removed = doc.running.waiters.get(askerKey);
			if (removed) {
				doc.running.waiters.delete(askerKey);
				for (const waiter of removed) waiter.resolve({ state: "superseded" });
				if (doc.running.waiters.size === 0) doc.running.abort.abort();
			}
		}
		for (let i = doc.queue.length - 1; i >= 0; i--) {
			const queued = doc.queue[i]!;
			const removed = queued.waiters.get(askerKey);
			if (!removed) continue;
			queued.waiters.delete(askerKey);
			for (const waiter of removed) waiter.resolve({ state: "superseded" });
			if (queued.waiters.size === 0) doc.queue.splice(i, 1);
		}
	}

	#pump(document: string, doc: DocumentQueue): void {
		if (doc.pumping) return;
		const loop = async () => {
			while (!this.#disposed && doc.queue.length > 0) {
				const next = doc.queue.shift()!;
				if (next.waiters.size === 0) continue;
				const active: ActiveJob = { ...next, abort: new AbortController(), done: false };
				doc.running = active;
				let outcome: { ok: true; value: LatexCompileResult } | { ok: false; error: unknown };
				try {
					outcome = { ok: true, value: await active.run(active) };
				} catch (error) {
					outcome = active.abort.signal.aborted
						? { ok: true, value: { state: "superseded" } }
						: { ok: false, error };
				} finally {
					active.done = true;
					if (doc.running === active) doc.running = undefined;
				}
				for (const [askerKey, waiters] of active.waiters) {
					for (const waiter of waiters) {
						if (doc.latestSeq.get(askerKey) === waiter.seq) doc.latestSeq.delete(askerKey);
						if (outcome.ok) waiter.resolve(outcome.value);
						else waiter.reject(outcome.error);
					}
				}
				active.waiters.clear();
			}
		};
		const pumping = loop().finally(() => {
			if (doc.pumping === pumping) doc.pumping = undefined;
			if (doc.queue.length > 0 && !this.#disposed) this.#pump(document, doc);
			else this.#pruneDoc(document, doc);
		});
		doc.pumping = pumping;
	}

	async #submit(
		peer: Peer,
		document: string,
		askerKey: string,
		seq: number,
		spec: {
			kind: "files" | "folder";
			key: string;
			fullKey: string;
			quick: boolean;
			blobHashes?: ReadonlySet<string>;
			run: (job: ActiveJob) => Promise<LatexCompileResult>;
		},
	): Promise<LatexCompileResult> {
		if (this.#gcClearing) throw new NodeError("busy", "LaTeX cache is currently being cleared");
		const doc = this.#doc(document);
		const canShare = (job: QueuedJob) => job.kind === spec.kind && (job.key === spec.key || job.key === spec.fullKey);

		// A complete result of the same files is as good for who asked for a quick one, and must not be cancelled for it.
		// For folders, an asker never shares its own running job because disk files outside overlays may have changed.
		const running = doc.running;
		if (
			running &&
			!running.done &&
			!running.abort.signal.aborted &&
			canShare(running) &&
			(spec.kind === "files" || !running.waiters.has(askerKey))
		) {
			let fresh = true;
			if (spec.kind === "folder" && running.diskFresh) {
				fresh = await running.diskFresh();
				if (this.#disposed || peer.closed || doc.latestSeq.get(askerKey) !== seq) return { state: "superseded" };
				if (this.#gcClearing) throw new NodeError("busy", "LaTeX cache is currently being cleared");
			}
			if (fresh && doc.running === running && !running.done && !running.abort.signal.aborted) {
				this.#supersedeAsker(doc, askerKey, true);
				return await new Promise<LatexCompileResult>((resolve, reject) => {
					this.#addWaiter(running, { askerKey, peer, seq, resolve, reject });
				});
			}
		}

		if (this.#gcClearing) throw new NodeError("busy", "LaTeX cache is currently being cleared");
		// A newer request replaces only an older one of the same asker, never another window's.
		this.#supersedeAsker(doc, askerKey);

		// Join an already-queued job of the exact same input (not yet started, so always fresh for folders too).
		const queuedMatch = doc.queue.find((item) => canShare(item));
		if (queuedMatch) {
			return await new Promise<LatexCompileResult>((resolve, reject) => {
				this.#addWaiter(queuedMatch, { askerKey, peer, seq, resolve, reject });
			});
		}

		return await new Promise<LatexCompileResult>((resolve, reject) => {
			const queued: QueuedJob = {
				kind: spec.kind,
				key: spec.key,
				fullKey: spec.fullKey,
				quick: spec.quick,
				waiters: new Map([[askerKey, [{ askerKey, peer, seq, resolve, reject }]]]),
				...(spec.blobHashes && { blobHashes: spec.blobHashes }),
				run: spec.run,
			};
			doc.queue.push(queued);
			this.#pump(document, doc);
		});
	}

	#emitProgress(document: string, job: ActiveJob, step: string, more: { done?: number; total?: number; name?: string } = {}): void {
		const sent = new Set<Peer>();
		for (const waiters of job.waiters.values()) {
			for (const { peer } of waiters) {
				if (!peer.closed && !sent.has(peer)) {
					sent.add(peer);
					peer.send({ type: "latex.progress", document, step, ...more });
				}
			}
		}
	}

	// ------------------------------------------------------------------ files

	async #put(peer: Peer, { document, hash, size, offset, data }: Request<"latex.put">): Promise<{ received: number }> {
		if (this.#gcClearing) throw new NodeError("busy", "LaTeX cache is currently being cleared");
		const blobs = join(this.#home(document), "blobs");
		if (existsSync(join(blobs, hash))) return { received: size };
		const bytes = fromBase64Url(data);
		if (!bytes) throw new NodeError("invalid", "data is not base64url");
		let uploads = this.#uploads.get(peer);
		if (!uploads) this.#uploads.set(peer, (uploads = new Map()));
		const key = `${document}:${hash}`;
		const drop = () => {
			clearTimeout(uploads.get(key)?.idle);
			uploads.delete(key);
			if (uploads.size === 0 && this.#uploads.get(peer) === uploads) this.#uploads.delete(peer);
		};
		if (offset === 0) {
			drop();
			if (!this.#uploads.has(peer)) this.#uploads.set(peer, uploads);
			uploads.set(key, { chunks: [], received: 0, idle: setTimeout(drop, UPLOAD_IDLE_MS).unref() });
		}
		const upload = uploads.get(key);
		if (!upload || upload.received !== offset) {
			if (uploads.size === 0 && this.#uploads.get(peer) === uploads) this.#uploads.delete(peer);
			throw new NodeError("invalid", `offset ${offset} does not continue the upload`);
		}
		upload.idle.refresh();
		upload.received += bytes.length;
		if (upload.received > size) {
			drop();
			throw new NodeError("too_large", "more data than the announced size");
		}
		let pending = 0;
		for (const items of this.#uploads.values()) for (const item of items.values()) pending += item.received;
		if (pending > PENDING_UPLOAD_BYTES) {
			drop();
			throw new NodeError("limit", "too many files are being sent at once");
		}
		upload.chunks.push(bytes);
		if (upload.received < size) return { received: upload.received };
		drop();
		const content = Buffer.concat(upload.chunks);
		if (sha256(content) !== hash) throw new NodeError("conflict", "the file's SHA-256 does not match");
		await mkdir(blobs, { recursive: true, mode: 0o700 });
		const temporary = join(blobs, `.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
		await writeFile(temporary, content, { mode: 0o600 });
		await rename(temporary, join(blobs, hash));
		return { received: size };
	}

	async #read(document: string, hash: string, offset: number): Promise<{ data: string; eof: boolean }> {
		const path = join(this.#home(document), "output", hash);
		const handle = await open(path, "r").catch((error: unknown) => {
			throw isMissing(error) ? new NodeError("not_found", "this output was replaced by a newer one") : error;
		});
		try {
			const buffer = Buffer.alloc(LATEX_LIMITS.chunkBytes);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
			return { data: toBase64Url(buffer.subarray(0, bytesRead)), eof: offset + bytesRead >= (await handle.stat()).size };
		} finally {
			await handle.close();
		}
	}

	detachPeer(peer: Peer): void {
		for (const upload of this.#uploads.get(peer)?.values() ?? []) clearTimeout(upload.idle);
		this.#uploads.delete(peer);
		const prefix = `${this.#peerId(peer)}`;
		const belongs = (askerKey: string) => askerKey === prefix || askerKey.startsWith(`${prefix}:`);
		for (const [document, doc] of this.#docs) {
			for (const askerKey of [...doc.latestSeq.keys()]) {
				if (belongs(askerKey)) doc.latestSeq.delete(askerKey);
			}
			if (doc.running) {
				for (const askerKey of [...doc.running.waiters.keys()]) {
					if (!belongs(askerKey)) continue;
					const removed = doc.running.waiters.get(askerKey)!;
					doc.running.waiters.delete(askerKey);
					for (const waiter of removed) waiter.resolve({ state: "superseded" });
				}
				if (doc.running.waiters.size === 0) doc.running.abort.abort();
			}
			for (let i = doc.queue.length - 1; i >= 0; i--) {
				const queued = doc.queue[i]!;
				for (const askerKey of [...queued.waiters.keys()]) {
					if (!belongs(askerKey)) continue;
					const removed = queued.waiters.get(askerKey)!;
					queued.waiters.delete(askerKey);
					for (const waiter of removed) waiter.resolve({ state: "superseded" });
				}
				if (queued.waiters.size === 0) doc.queue.splice(i, 1);
			}
			this.#pruneDoc(document, doc);
		}
	}

	async dispose(): Promise<void> {
		this.#disposed = true;
		this.#closing.abort();
		const drain: Promise<unknown>[] = [];
		for (const doc of this.#docs.values()) {
			doc.latestSeq.clear();
			doc.running?.abort.abort();
			for (const queued of doc.queue.splice(0)) {
				for (const waiters of queued.waiters.values()) {
					for (const waiter of waiters) waiter.resolve({ state: "superseded" });
				}
				queued.waiters.clear();
			}
			if (doc.pumping) drain.push(doc.pumping);
		}
		for (const uploads of this.#uploads.values()) for (const upload of uploads.values()) clearTimeout(upload.idle);
		await Promise.allSettled([this.#installing, ...drain]);
		this.#docs.clear();
	}

	// ------------------------------------------------------------------ compiling

	async #compile(peer: Peer, document: string, main: string, files: LatexFile[], quick: boolean, client?: string): Promise<LatexCompileResult> {
		if (this.#gcClearing) throw new NodeError("busy", "LaTeX cache is currently being cleared");
		this.#preparingCount++;
		try {
			const names = new Set(files.map((file) => file.path.toLowerCase()));
			// macOS does not tell `A.tex` from `a.tex`.
			if (names.size !== files.length) throw new NodeError("invalid", "two files have the same name");
			if (!files.some((file) => file.path === main) || main.startsWith("-") || !main.endsWith(".tex")) throw new NodeError("invalid", "the main file must be a .tex file of the document");
			if (files.reduce((sum, file) => sum + file.size, 0) > LATEX_LIMITS.documentBytes) throw new NodeError("too_large", `the files are larger than ${LATEX_LIMITS.documentBytes} bytes together`);
			const askerKey = this.#askerKey(peer, client);
			const doc = this.#doc(document);
			const seq = ++this.#nextRequest;
			doc.latestSeq.set(askerKey, seq);
			const problem = await this.#problem();
			if (problem) {
				if (doc.latestSeq.get(askerKey) === seq) doc.latestSeq.delete(askerKey);
				this.#pruneDoc(document, doc);
				throw new NodeError("unsupported", problem);
			}
			if (this.#disposed || peer.closed || doc.latestSeq.get(askerKey) !== seq) return { state: "superseded" };
			const blobs = join(this.#home(document), "blobs");
			const hashes = [...new Set(files.map((file) => file.hash))].filter((hash) => !existsSync(join(blobs, hash)));
			if (hashes.length > 0) {
				if (doc.latestSeq.get(askerKey) === seq) doc.latestSeq.delete(askerKey);
				this.#pruneDoc(document, doc);
				return { state: "missing", hashes };
			}

			const sortedFiles = files.map(({ path, hash }) => [path, hash]).sort();
			const keyOf = (q: boolean) => sha256(JSON.stringify(["files", main, sortedFiles, q]));
			return await this.#submit(peer, document, askerKey, seq, {
				kind: "files",
				key: keyOf(quick),
				fullKey: keyOf(false),
				quick,
				blobHashes: new Set(files.map((file) => file.hash)),
				run: (job) => this.#run(job, document, main, files, quick),
			});
		} finally {
			this.#preparingCount--;
		}
	}

	async #run(job: ActiveJob, document: string, main: string, files: LatexFile[], quick: boolean): Promise<LatexCompileResult> {
		const { signal } = job.abort;
		signal.throwIfAborted();
		const progress = (step: string, more: { done?: number; total?: number; name?: string } = {}) => this.#emitProgress(document, job, step, more);
		if (!this.#toolchain.installed) {
			await this.#install(signal);
			const problem = await this.#problem();
			if (problem) throw new NodeError("unsupported", problem);
		}
		const home = this.#home(document);
		const blobs = join(home, "blobs");
		const missing = [...new Set(files.map((file) => file.hash))].filter((hash) => !existsSync(join(blobs, hash)));
		if (missing.length > 0) return { state: "missing", hashes: missing };
		await utimes(home, new Date(), new Date());
		const work = join(home, "work");
		const sources = await this.#placeSources(document, home, main, files);
		const isSource = new Set(files.map((file) => file.path));

		await this.#takeEngine(signal);
		try {
			const started = performance.now();
			const elapsed = () => Math.round(performance.now() - started);
			progress("compile");
			if (quick && existsSync(join(work, `${main.replace(/\.tex$/, "")}.aux`))) {
				const before = await this.#intermediates(work, isSource);
				const once = await this.#engine(work, main, signal, progress, ["-r", "0"]);
				if (once.stopped || once.code === 0) {
					const collected = await this.#collect(home, main, once, sources, elapsed());
					// The same content means that the pass read what it wrote, so another one would change nothing.
					const isFinal = once.stopped !== undefined || (await this.#intermediates(work, isSource)) === before;
					signal.throwIfAborted();
					return isFinal ? collected : { ...collected, provisional: true };
				}
				// The error may come from the intermediate files, which only the complete way finds out.
			} else if (!quick && existsSync(join(work, `${main.replace(/\.tex$/, "")}.aux`)) && existsSync(join(work, `${main.replace(/\.tex$/, "")}.bbl`))) {
				// Tectonic's default rerun loop forces an extra TeX pass whenever BibTeX runs, even if `.aux`/`.bbl` are already identical.
				// Stepping with `-r 0` and checking SHA-256 of intermediates reaches the exact same fixed point without the redundant pass.
				let before = await this.#intermediates(work, isSource);
				for (let pass = 0; pass < MAX_SETTLE_PASSES; pass++) {
					const once = await this.#engine(work, main, signal, progress, ["-r", "0"]);
					if (once.stopped) {
						signal.throwIfAborted();
						return await this.#collect(home, main, once, sources, elapsed());
					}
					if (once.code !== 0) break;
					const after = await this.#intermediates(work, isSource);
					if (after === before) {
						signal.throwIfAborted();
						return await this.#collect(home, main, once, sources, elapsed());
					}
					before = after;
				}
				// Still changing after MAX_SETTLE_PASSES: fall through to Tectonic's own rerun rule.
			}
			let result = await this.#engine(work, main, signal, progress);
			// Intermediate files of an earlier state can break a document that is fine, so an error counts only without them.
			const kept = join(home, "kept");
			await rm(kept, { recursive: true, force: true });
			if (!result.stopped && result.code !== 0 && (await this.#moveIntermediates(work, kept, isSource))) {
				result = await this.#engine(work, main, signal, progress);
				// The error is real. With them, the compilation after its repair is fast again.
				if (result.code !== 0) await this.#moveIntermediates(kept, work, new Set(), isSource);
			}
			signal.throwIfAborted();
			return await this.#collect(home, main, result, sources, elapsed());
		} finally {
			this.#engines--;
			this.#waiting.shift()?.();
			await this.#forgetOldDocuments(home);
		}
	}

	async #compileFolder(
		peer: Peer,
		document: string,
		root: string,
		main: string,
		overlays: readonly LatexOverlay[],
		quick: boolean,
		client?: string,
	): Promise<LatexCompileResult> {
		if (this.#gcClearing) throw new NodeError("busy", "LaTeX cache is currently being cleared");
		this.#preparingCount++;
		try {
			if (!isSafeRelPath(main) || main.startsWith("-") || !main.endsWith(".tex") || isForbiddenConfigPath(main)) {
				throw new NodeError("invalid", "the main file must be a .tex file of the document");
			}
			const askerKey = this.#askerKey(peer, client);
			const doc = this.#doc(document);
			const seq = ++this.#nextRequest;
			doc.latestSeq.set(askerKey, seq);
			let realRoot: string;
			try {
				realRoot = await validateFolderRoot(root, this.#options.pathPolicy);
				await validateFolderOverlays(realRoot, overlays, this.#options.pathPolicy);
				const problem = await this.#problem();
				if (problem) throw new NodeError("unsupported", problem);
			} catch (error) {
				if (doc.latestSeq.get(askerKey) === seq) doc.latestSeq.delete(askerKey);
				this.#pruneDoc(document, doc);
				throw error;
			}
			if (this.#disposed || peer.closed || doc.latestSeq.get(askerKey) !== seq) return { state: "superseded" };

			const sortedOverlays = overlays
				.map(({ path, text }) => [path, sha256(text)] as const)
				.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
			const keyOf = (q: boolean) => sha256(JSON.stringify(["folder", realRoot, main, sortedOverlays, q]));
			return await this.#submit(peer, document, askerKey, seq, {
				kind: "folder",
				key: keyOf(quick),
				fullKey: keyOf(false),
				quick,
				run: (job) => this.#runFolder(job, document, realRoot, main, overlays, quick),
			});
		} finally {
			this.#preparingCount--;
		}
	}

	async #runFolder(
		job: ActiveJob,
		document: string,
		realRoot: string,
		main: string,
		overlays: readonly LatexOverlay[],
		quick: boolean,
	): Promise<LatexCompileResult> {
		const { signal } = job.abort;
		signal.throwIfAborted();
		const progress = (step: string, more: { done?: number; total?: number; name?: string } = {}) => this.#emitProgress(document, job, step, more);
		if (!this.#toolchain.installed) {
			await this.#install(signal);
			const problem = await this.#problem();
			if (problem) throw new NodeError("unsupported", problem);
		}
		const home = this.#home(document);
		const blobs = join(home, "blobs");
		await mkdir(blobs, { recursive: true, mode: 0o700 });
		await utimes(home, new Date(), new Date());
		const snapshot = await collectFolder({
			root: realRoot,
			main,
			overlays,
			blobsDir: blobs,
			hashCache: this.#folderHashCache,
			...(this.#options.pathPolicy && { pathPolicy: this.#options.pathPolicy }),
			signal,
		});
		signal.throwIfAborted();

		const overlaySet = new Set(overlays.map((o) => o.path));
		const diskEntries: { fullPath: string; ino: bigint; size: number; mtimeNs: bigint; ctimeNs: bigint }[] = [];
		for (const file of snapshot.files) {
			if (overlaySet.has(file.path)) continue;
			const fullPath = join(realRoot, file.path);
			const st = await stat(fullPath, { bigint: true }).catch(() => undefined);
			if (st) diskEntries.push({ fullPath, ino: st.ino, size: Number(st.size), mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs });
		}
		if (diskEntries.length > 0) {
			job.diskFresh = async () => {
				for (const entry of diskEntries) {
					const st = await stat(entry.fullPath, { bigint: true }).catch(() => undefined);
					if (!st || st.ino !== entry.ino || Number(st.size) !== entry.size || st.mtimeNs !== entry.mtimeNs || st.ctimeNs !== entry.ctimeNs) {
						return false;
					}
				}
				return true;
			};
		}

		const work = join(home, "work");
		let sources = await this.#placeSources(document, home, main, snapshot.files);
		let isSource = new Set(snapshot.files.map((file) => file.path));

		const finalize = (collected: DoneResult, provisional = false): DoneResult => {
			const extraWarnings = skippedDiagnostics(snapshot.skipped, snapshot.warnings);
			const diagnostics = extraWarnings.length > 0 ? mergeDiagnostics(collected.diagnostics, extraWarnings) : collected.diagnostics;
			const compiledFiles = snapshot.files
				.map(({ path, hash }) => ({ path, hash }))
				.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
			const skipped = snapshot.skipped.slice(0, MAX_REPORTED_SKIPPED);
			return {
				...collected,
				diagnostics,
				...(provisional && { provisional: true }),
				files: compiledFiles,
				...(skipped.length > 0 && { skipped }),
				...(snapshot.rescued.length > 0 && { rescued: [...snapshot.rescued] }),
			};
		};

		const tryRescue = async (run: RunResult): Promise<boolean> => {
			if (run.stopped || snapshot.source !== "git") return false;
			const stem = join(work, main.replace(/\.tex$/, ""));
			const log = (await readRegular(`${stem}.log`, 16 * MiB))?.toString("utf8") ?? "";
			const bibLog = (await readRegular(`${stem}.blg`, 16 * MiB))?.toString("utf8") ?? "";
			const rescued = await rescueMissingFiles(snapshot, {
				main,
				blobsDir: blobs,
				...(this.#options.pathPolicy && { pathPolicy: this.#options.pathPolicy }),
				output: run.output,
				log,
				bibLog,
				maxRescuedTotal: MAX_RESCUED_FILES,
			});
			if (rescued.added.length === 0) return false;
			sources = await this.#placeSources(document, home, main, snapshot.files);
			isSource = new Set(snapshot.files.map((file) => file.path));
			return true;
		};

		await this.#takeEngine(signal);
		try {
			const started = performance.now();
			const elapsed = () => Math.round(performance.now() - started);
			progress("compile");
			for (let rescuePass = 0; ; rescuePass++) {
				const stem = main.replace(/\.tex$/, "");
				if (rescuePass === 0 && quick && existsSync(join(work, `${stem}.aux`))) {
					const before = await this.#intermediates(work, isSource);
					const once = await this.#engine(work, main, signal, progress, ["-r", "0"]);
					if (once.stopped || once.code === 0) {
						if (rescuePass < MAX_RESCUE_PASSES && (await tryRescue(once))) continue;
						const collected = await this.#collect(home, main, once, sources, elapsed());
						const isFinal = once.stopped !== undefined || (await this.#intermediates(work, isSource)) === before;
						signal.throwIfAborted();
						return finalize(collected, !isFinal);
					}
					if (rescuePass < MAX_RESCUE_PASSES && (await tryRescue(once))) continue;
				} else if (rescuePass === 0 && !quick && existsSync(join(work, `${stem}.aux`)) && existsSync(join(work, `${stem}.bbl`))) {
					let before = await this.#intermediates(work, isSource);
					let rescued = false;
					for (let pass = 0; pass < MAX_SETTLE_PASSES; pass++) {
						const once = await this.#engine(work, main, signal, progress, ["-r", "0"]);
						if (once.stopped) {
							signal.throwIfAborted();
							return finalize(await this.#collect(home, main, once, sources, elapsed()));
						}
						if (once.code !== 0) {
							if (rescuePass < MAX_RESCUE_PASSES && (await tryRescue(once))) rescued = true;
							break;
						}
						if (rescuePass < MAX_RESCUE_PASSES && (await tryRescue(once))) {
							rescued = true;
							break;
						}
						const after = await this.#intermediates(work, isSource);
						if (after === before) {
							signal.throwIfAborted();
							return finalize(await this.#collect(home, main, once, sources, elapsed()));
						}
						before = after;
					}
					if (rescued) continue;
					// Still changing after MAX_SETTLE_PASSES: fall through to Tectonic's own rerun rule.
				}
				let result = await this.#engine(work, main, signal, progress);
				if (rescuePass < MAX_RESCUE_PASSES && (await tryRescue(result))) continue;
				const kept = join(home, "kept");
				await rm(kept, { recursive: true, force: true });
				if (!result.stopped && result.code !== 0 && (await this.#moveIntermediates(work, kept, isSource))) {
					result = await this.#engine(work, main, signal, progress);
					if (rescuePass < MAX_RESCUE_PASSES && (await tryRescue(result))) {
						continue;
					}
					if (result.code !== 0) await this.#moveIntermediates(kept, work, new Set(), isSource);
				}
				signal.throwIfAborted();
				return finalize(await this.#collect(home, main, result, sources, elapsed()));
			}
		} finally {
			this.#engines--;
			this.#waiting.shift()?.();
			await this.#forgetOldDocuments(home);
		}
	}

	/** Typing cancels a compilation, but never the installation that all documents wait for. */
	async #install(signal: AbortSignal): Promise<void> {
		this.#installing ??= this.#toolchain
			.install(({ step, done, total }) => {
				for (const [document, doc] of this.#docs) {
					if (doc.running) this.#emitProgress(document, doc.running, step, { done, total });
				}
			}, this.#closing.signal)
			.finally(() => {
				this.#installing = undefined;
			});
		await new Promise<void>((resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			this.#installing!.then(resolve, reject);
		});
	}

	async #takeEngine(signal: AbortSignal): Promise<void> {
		while (this.#engines >= MAX_ENGINES) await new Promise<void>((resolve) => this.#waiting.push(resolve));
		this.#engines++;
		if (!signal.aborted) return;
		this.#engines--;
		this.#waiting.shift()?.();
		signal.throwIfAborted();
	}

	/** Makes the working directory hold exactly the document's files, besides intermediate ones. Returns the text files. */
	async #placeSources(document: string, home: string, main: string, files: LatexFile[]): Promise<Map<string, string>> {
		const work = join(home, "work");
		await mkdir(work, { recursive: true, mode: 0o700 });
		const listPath = join(home, "sources.json");
		const before = new Map<string, string>(JSON.parse((await readRegular(listPath, 4 * MiB))?.toString("utf8") ?? "[]") as [string, string][]);
		const prevPlaced = this.#placed.get(document);
		// Until everything is in place, nothing is taken for unchanged.
		await writeFile(listPath, "[]");
		await this.#removeLinks(work);
		const wanted = new Set(files.map((file) => file.path));
		for (const path of before.keys()) if (!wanted.has(path)) await rm(join(work, path), { force: true, recursive: true });

		const texts = new Map<string, string>();
		const toWrite = new Map<string, { hash: string; content: Buffer }>();
		const nextPlaced = new Map<string, PlacedEntry>();
		const isTextPath = (p: string) => /\.(tex|bib|sty|cls|ltx|bst|bbl)$/i.test(p);

		// First pass: reuse stat-verified unchanged files in `work/` without re-reading blobs or `work/` bytes!
		for (const { path, hash, size } of files) {
			const cached = prevPlaced?.files.get(path);
			const target = join(work, path);
			if (cached && cached.hash === hash && (!isTextPath(path) || cached.text !== undefined)) {
				const st = await lstat(target, { bigint: true }).catch(() => undefined);
				if (st && st.isFile() && st.ino === cached.ino && Number(st.size) === cached.size && st.mtimeNs === cached.mtimeNs && st.ctimeNs === cached.ctimeNs) {
					nextPlaced.set(path, cached);
					if (cached.text !== undefined) texts.set(path, cached.text);
					continue;
				}
			}
			const content = await readRegular(join(home, "blobs", hash), LATEX_LIMITS.fileBytes);
			if (!content || content.length !== size) throw new NodeError("invalid", `${path} does not have the announced size`);
			const text = isTextPath(path) ? content.toString("utf8") : undefined;
			if (text !== undefined) texts.set(path, text);
			toWrite.set(path, { hash, content });
		}

		const shim = [...texts].some(([path, text]) => path.endsWith(".tex") && text.includes("\\DocumentMetadata"));
		// If `shim` or `main` changed since the cached placement, rewrite affected main files cleanly.
		const forceRewrite = new Set<string>();
		if (prevPlaced?.shim !== shim || prevPlaced?.main !== main) {
			forceRewrite.add(main);
			if (prevPlaced?.shim && prevPlaced.main && prevPlaced.main !== main) forceRewrite.add(prevPlaced.main);
		}
		for (const path of forceRewrite) {
			if (toWrite.has(path)) continue;
			const file = files.find((f) => f.path === path);
			if (!file) continue;
			const content = await readRegular(join(home, "blobs", file.hash), LATEX_LIMITS.fileBytes);
			if (!content || content.length !== file.size) throw new NodeError("invalid", `${path} does not have the announced size`);
			toWrite.set(path, { hash: file.hash, content });
			nextPlaced.delete(path);
		}

		for (const [path, { hash, content: original }] of toWrite) {
			let content = original;
			if (path === main && shim) {
				const start = original.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
				content = Buffer.concat([original.subarray(0, start), Buffer.from(METADATA_SHIM), original.subarray(start)]);
			}
			const target = join(work, path);
			// A run can overwrite a file of the document, so compare what is there and not what was put there.
			const present = await readRegular(target, 2 * LATEX_LIMITS.fileBytes).catch(() => undefined);
			if (!present?.equals(content)) {
				await rm(target, { force: true, recursive: true });
				await mkdir(join(target, ".."), { recursive: true, mode: 0o700 });
				await writeFile(target, content, { mode: 0o600, flag: "wx" });
			}
			const st = await lstat(target, { bigint: true });
			const text = texts.get(path);
			nextPlaced.set(path, {
				hash,
				ino: st.ino,
				size: Number(st.size),
				mtimeNs: st.mtimeNs,
				ctimeNs: st.ctimeNs,
				...(text !== undefined ? { text } : {}),
			});
		}
		this.#placed.set(document, { main, shim, files: nextPlaced });
		await writeFile(listPath, JSON.stringify(files.map(({ path, hash }) => [path, hash])));
		const used = new Set(files.map((file) => file.hash));
		const doc = this.#docs.get(document);
		if (doc) {
			for (const queued of doc.queue) {
				if (queued.blobHashes) for (const hash of queued.blobHashes) used.add(hash);
			}
		}
		const blobCutoff = Date.now() - BLOB_GRACE_MS;
		for (const name of await readdir(join(home, "blobs"))) {
			if (used.has(name)) continue;
			const info = await stat(join(home, "blobs", name)).catch(() => undefined);
			if (!info || info.mtimeMs < blobCutoff) await rm(join(home, "blobs", name), { force: true });
		}
		return texts;
	}

	/** TeX makes no links, and the confinement forbids them. This process must not follow one all the same. */
	async #removeLinks(directory: string): Promise<void> {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) await this.#removeLinks(path);
			else if (!entry.isFile()) await rm(path, { force: true });
		}
	}

	/** The names and the content of all intermediate files, as one text. */
	async #intermediates(directory: string, isSource: ReadonlySet<string>, prefix = ""): Promise<string> {
		const found: string[] = [];
		for (const entry of (await readdir(join(directory, prefix), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const path = prefix + entry.name;
			if (path === ".cache/fontconfig") continue;
			if (entry.isDirectory()) {
				const nested = await this.#intermediates(directory, isSource, `${path}/`);
				if (nested) found.push(nested);
			} else if (entry.isFile() && !isSource.has(path) && !/\.(log|blg|pdf|synctex\.gz|xdv)$/.test(path)) {
				const content = await readRegular(join(directory, path), LIMITS.fileBytes);
				if (content) found.push(JSON.stringify([path, sha256(content)]));
			}
		}
		return found.join("\n");
	}

	/** Moves files not in `except`, replacing those at the target that are not in `protect`. True when there was one. */
	async #moveIntermediates(from: string, to: string, except: ReadonlySet<string>, protect: ReadonlySet<string> = new Set(), prefix = ""): Promise<boolean> {
		let moved = false;
		for (const entry of await readdir(join(from, prefix), { withFileTypes: true })) {
			const path = prefix + entry.name;
			if (path === ".cache/fontconfig") continue;
			if (entry.isDirectory()) moved = (await this.#moveIntermediates(from, to, except, protect, `${path}/`)) || moved;
			else if (entry.isFile() && !except.has(path) && !protect.has(path) && !/\.(log|blg|pdf|synctex\.gz)$/.test(path)) {
				await mkdir(join(to, prefix), { recursive: true, mode: 0o700 });
				await rename(join(from, path), join(to, path));
				moved = true;
			}
		}
		return moved;
	}

	/** Runs the engine until it needs no further package. */
	async #engine(work: string, main: string, signal: AbortSignal, progress: (step: string, more?: { done?: number; name?: string }) => void, options: readonly string[] = []): Promise<RunResult> {
		await this.#toolchain.ensureFontsConf();
		const { program, cacheDir } = this.#toolchain;
		await mkdir(join(work, ".cache", "fontconfig"), { recursive: true, mode: 0o700 });
		const args = ["--color", "never", "-X", "compile", "--untrusted", "--keep-intermediates", "--keep-logs", "--synctex", ...options, "-b", SEALED_BUNDLE_URL, main];
		const deadline = performance.now() + TOTAL_MS;
		const stem = main.replace(/\.tex$/, "");
		for (let fetched = 0; ; ) {
			// Else the outputs of an earlier run could be taken for those of this one.
			for (const extension of ["pdf", "log", "blg", "synctex.gz"]) await rm(join(work, `${stem}.${extension}`), { force: true, recursive: true });
			const launch = (this.#options.launch ?? confine)({ program, cacheDir, workDir: work }, args, LIMITS, { TECTONIC_CACHE_DIR: cacheDir });
			let needed: string | undefined;
			const result = await runLimited(launch, {
				timeoutMs: RUN_MS,
				memoryBytes: LIMITS.memoryBytes,
				maxOutputBytes: 4 * MiB,
				signal,
				onLine: (line) => {
					const name = /^note: downloading (\S+)$/.exec(line)?.[1];
					if (!name || !this.#toolchain.canFetch(name)) return false;
					needed = name;
					return true;
				},
			});
			signal.throwIfAborted();
			if (!needed) return result;
			if (++fetched > MAX_FETCHES || performance.now() > deadline) throw new NodeError("limit", "the document needs too many packages");
			progress("fetch", { name: needed, done: fetched });
			const added = await this.#toolchain.fetchPackage(needed, signal);
			await rm(join(work, ".cache", "fontconfig"), { recursive: true, force: true });
			await mkdir(join(work, ".cache", "fontconfig"), { recursive: true, mode: 0o700 });
			this.#options.log(`latex: fetched ${added.length} package files for ${needed}`);
			progress("compile");
		}
	}

	async #collect(home: string, main: string, run: RunResult, sources: ReadonlyMap<string, string>, milliseconds: number): Promise<DoneResult> {
		const stem = join(home, "work", main.replace(/\.tex$/, ""));
		const text = async (extension: string) => (await readRegular(`${stem}.${extension}`, 16 * MiB))?.toString("utf8") ?? "";
		const [log, bibLog] = [await text("log"), await text("blg")];
		const diagnostics = readDiagnostics({ output: run.output, log, bibLog, sources, base: main.includes("/") ? main.slice(0, main.lastIndexOf("/") + 1) : "" });
		const failedRun = run.stopped !== undefined || run.code !== 0;
		const done = { state: "done", milliseconds, log: collectLog(log, run.output, failedRun) } as const;
		const failed = (message?: string): DoneResult => ({
			...done,
			ok: false,
			diagnostics: message && !diagnostics.some((item) => item.severity === "error") ? [{ severity: "error", message, hints: [] }, ...diagnostics] : diagnostics,
		});
		if (run.stopped) {
			const why = {
				timeout: `Compiling took longer than ${RUN_MS / 1000} seconds and was stopped. The document may repeat something for ever.`,
				memory: `Compiling needed more than ${LIMITS.memoryBytes / MiB} MB of memory and was stopped.`,
				output: "The engine printed too much and was stopped.",
				unmeasured: "Compiling was stopped because its use of memory could not be measured.",
				cancelled: "Compiling was cancelled.",
				caller: "Compiling was stopped.",
			}[run.stopped];
			return { ...done, ok: false, diagnostics: [{ severity: "error", message: why, hints: [] }, ...diagnostics] };
		}
		if (run.code !== 0) {
			const detail = failureContext(run.output);
			return failed(`The engine stopped without naming an error (${run.signal ?? `code ${run.code}`})${detail ? `: ${detail}` : ""}`);
		}
		const pdf = await readRegular(`${stem}.pdf`, LATEX_LIMITS.pdfBytes);
		if (!pdf) return failed("The document has no pages.");
		const synctex = await readRegular(`${stem}.synctex.gz`, LATEX_LIMITS.pdfBytes);
		const output = join(home, "output");
		await mkdir(output, { recursive: true, mode: 0o700 });
		const store = async (bytes: Buffer): Promise<LatexOutput> => {
			const hash = sha256(bytes);
			await writeFile(join(output, hash), bytes, { mode: 0o600 });
			return { hash, size: bytes.length };
		};
		const outputs = { pdf: await store(pdf), ...(synctex && { synctex: await store(synctex) }) };
		const current = new Set(Object.values(outputs).map((item) => item.hash));
		const existing: { name: string; at: number }[] = [];
		for (const name of await readdir(output)) {
			if (current.has(name)) continue;
			const info = await stat(join(output, name)).catch(() => undefined);
			if (info) existing.push({ name, at: info.mtimeMs });
		}
		existing.sort((a, b) => b.at - a.at);
		const keepExtra = Math.max(0, KEPT_OUTPUTS - current.size);
		for (const { name } of existing.slice(keepExtra)) await rm(join(output, name), { force: true });
		return { ...done, ok: true, diagnostics, ...outputs };
	}

	async #forgetOldDocuments(except: string): Promise<void> {
		const homes: { path: string; at: number }[] = [];
		const inUse = new Set([
			except,
			...[...this.#docs.entries()].filter(([, doc]) => doc.running || doc.queue.length > 0).map(([document]) => this.#home(document)),
		]);
		for (const name of await readdir(this.#options.directory)) {
			const path = join(this.#options.directory, name);
			if (!/^[0-9a-f]{32}$/.test(name) || !(await lstat(path)).isDirectory()) continue;
			homes.push({ path, at: (await stat(path)).mtimeMs });
		}
		homes.sort((a, b) => b.at - a.at);
		for (const { path } of homes.slice(KEPT_DOCUMENTS)) if (!inUse.has(path)) await rm(path, { recursive: true, force: true });
	}
}
