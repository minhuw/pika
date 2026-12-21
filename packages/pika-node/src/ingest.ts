/**
 * Daemon-owned JSONL trajectory & Herder ingest uploader (`packages/pika-node/src/ingest.ts`).
 *
 * Replaces worker-side `pika/uploader.ts` + `pika/store.ts` so `pkn_` credentials and direct
 * server HTTP stay strictly inside `pika-node` daemon (zero tokens in `agent-host` workers):
 * - Streams session (`session:<id>`) and Herder journal (`herder:<runId>`) JSONL files by byte cursor.
 * - Persists mode-`0600` cursor state under `$PIKA_NODE_HOME/pika/` (`streams/`, `streams/done/`, `spool/parked/`).
 * - Posts gzip-compressed batches to `POST /api/node/ingest/batch` with `Authorization: Bearer <pkn_>`.
 * - Sends Herder `goalMd` and `planMd` inline directly on `IngestStreamWire` (max 256 KiB each, works even
 *   when `lines` is `[]`, zero top-level `documents[]` array).
 * - Stages oversized lines (`> 8 MiB`, up to `32 MiB`) via `PUT /api/node/ingest/stage-line`, adapts batch budget
 *   on HTTP 413, recovers from HTTP 409 gaps, and halts on HTTP 401 until credentials change.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { type ClientRequest, request as httpRequest, type OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { DaemonIngestIpcBridge, DaemonIngestStatus } from "@pika/agent-modules/host-context";
import { VERSION } from "./paths.ts";
import type { ServerConfig } from "./store.ts";

export const MAX_BATCH_BYTES = 8 * 1024 * 1024 - 64 * 1024;
export const MAX_BATCH_LINES = 4_096;
export const MAX_INGEST_BATCH_STREAMS = 256;
export const MAX_STAGED_LINES_PER_BATCH = 1;
export const MAX_COMMIT_BATCH_RPC_BYTES = 3 * 1024 * 1024;
export const STAGE_LINE_THRESHOLD_BYTES = 8 * 1024 * 1024;
export const MAX_STAGED_LINE_BYTES = 32 * 1024 * 1024;
export const MAX_INLINE_HERDER_DOC_BYTES = 256 * 1024;
export const BUDGET_RECOVERY_STREAK = 10;
export const BUDGET_RECOVERY_STEP = 1024 * 1024;
export const DEFAULT_HERDER_IDLE_CLOSE_MS = 5 * 60_000;

const SCAN_CHUNK = 256 * 1024;
const MAX_EXPAND_READ_CHUNK = 1024 * 1024;
const MIN_BATCH_BYTES = 256 * 1024;
const BATCH_OVERHEAD = 512;
const STREAM_OVERHEAD = 256;
const REQUEST_TIMEOUT_MS = 30_000;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const HALTED_401 = "the server rejected the token (401); uploads stopped until credentials update";

const gzipAsync = promisify(gzip);

export type IngestStreamKind = "session" | "herder-journal";

export interface StreamState {
	key: string;
	kind: IngestStreamKind;
	path: string;
	length: number;
	meta?: Record<string, unknown>;
	stopped?: string;
	docs?: { goal?: string; plan?: string };
	docsUrl?: string;
	updatedAt: string;
}

export interface StagedLineRef {
	stagedKey: string;
	rawBytes: number;
	sha256: string;
}

export interface StageLineRequest {
	url: string;
	token: string;
	streamKey: string;
	offset: number;
	path: string;
	rawBytes: number;
}

export interface IngestTransport {
	postBatch(url: string, token: string, body: Buffer): Promise<{ status: number; text: string }>;
	stageLine(request: StageLineRequest): Promise<{ status: number; text: string; computedSha256?: string }>;
}

export interface IngestServiceOptions {
	dir: string;
	getServer: () => ServerConfig | undefined;
	piVersion?: string;
	stageLineThresholdBytes?: number;
	maxStagedLineBytes?: number;
	scanIntervalMs?: number;
	herderIdleCloseMs?: number;
	transport?: IngestTransport;
	log?: (line: string) => void;
}

export interface IngestStreamWire {
	key: string;
	kind: IngestStreamKind;
	offset: number;
	path: string;
	lines: string[];
	meta?: Record<string, unknown>;
	stagedLines?: StagedLineRef[];
	goalMd?: string;
	planMd?: string;
}

export type MeasuredLine =
	| { kind: "incomplete" }
	| { kind: "line"; lineBytes: number; totalBytes: number }
	| { kind: "too_large"; seenBytes: number };

export type ReadLinesResult =
	| { kind: "ok"; lines: string[] }
	| { kind: "invalid_utf8"; offset: number };

interface PendingHerderDocs {
	goal?: { content: string; sha256: string };
	plan?: { content: string; sha256: string };
}

interface DocStatCache {
	path: string;
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
	ino: bigint;
	sha256?: string;
	oversized?: boolean;
}

interface Stream {
	state: StreamState;
	open: number;
	size?: number;
	gapRetries: number;
	stagedRetries: number;
	invalidStagedRetries: number;
	pendingDocs?: PendingHerderDocs;
	docStats?: { goal?: DocStatCache; plan?: DocStatCache };
	lastActivityAt: number;
}

interface BatchStream extends IngestStreamWire {
	pendingStage?: { path: string; offset: number; rawBytes: number };
	docHashes?: { goal?: string; plan?: string };
}

interface Batch {
	streams: BatchStream[];
	ends: Map<string, number>;
	units: number;
	first?: { key: string; offset: number; hasDocsOnly?: boolean };
}

type Outcome = "progress" | "retry" | "stop";

const isErrno = (error: unknown, code: string): boolean =>
	Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === code);
const missing = (error: unknown): boolean => isErrno(error, "ENOENT");
const ignoreMissing = (error: unknown): void => {
	if (!missing(error)) throw error;
};
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
const isRecord = (value: unknown): value is Record<string, unknown> =>
	Boolean(value && typeof value === "object" && !Array.isArray(value));

function parseJsonObject(text: string): Record<string, unknown> | undefined {
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as unknown;
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

async function writeAtomicPrivate(file: string, data: string): Promise<void> {
	await mkdir(dirname(file), { recursive: true, mode: DIR_MODE });
	const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	await writeFile(tmp, data, { mode: FILE_MODE });
	await chmod(tmp, FILE_MODE).catch(ignoreMissing);
	await rename(tmp, file);
}

async function raceTimeout<T>(promise: Promise<T> | undefined, ms: number): Promise<T | undefined> {
	if (!promise) return undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), ms);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** Streams `[offset, end)` in bounded chunks to measure the next newline-terminated line without buffering it.
 * `maxBytes` is the maximum canonical wire size (`lineBytes + 1 <= maxBytes`, matching `PJL_MAX_LINE_BYTES`). */
export async function measureNextLine(
	path: string,
	offset: number,
	end: number,
	maxBytes = MAX_STAGED_LINE_BYTES,
): Promise<MeasuredLine> {
	if (end <= offset) return { kind: "incomplete" };
	const handle = await open(path, "r");
	try {
		const buf = Buffer.allocUnsafe(SCAN_CHUNK);
		let pos = offset;
		const limit = Math.min(end, offset + maxBytes);
		while (pos < limit) {
			const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, limit - pos), pos);
			if (bytesRead <= 0) return { kind: "incomplete" };
			const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
			if (nl >= 0) {
				const lineBytes = pos - offset + nl;
				const totalBytes = lineBytes + 1;
				return totalBytes > maxBytes
					? { kind: "too_large", seenBytes: totalBytes }
					: { kind: "line", lineBytes, totalBytes };
			}
			pos += bytesRead;
		}
		return pos - offset >= maxBytes ? { kind: "too_large", seenBytes: pos - offset } : { kind: "incomplete" };
	} finally {
		await handle.close();
	}
}

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Reads complete newline-terminated lines between `offset` and `end` with strict line-by-line UTF-8
 * decoding (`ignoreBOM: true` preserves leading UTF-8 BOM `0xEF 0xBB 0xBF` and preserves `\r` verbatim).
 * When `allowExpand` is false, never reads past `maxBytes` (returns `lines: []` if the next line exceeds
 * the remaining batch budget). When `allowExpand` is true and no newline appears within `maxBytes`, reads
 * incremental chunks without re-reading earlier bytes until the first newline completes. */
export async function readLines(
	path: string,
	offset: number,
	end: number,
	maxBytes: number,
	allowExpand = true,
): Promise<ReadLinesResult> {
	if (end <= offset || maxBytes <= 0) return { kind: "ok", lines: [] };
	const handle = await open(path, "r");
	try {
		const initialWant = Math.max(1, Math.min(end - offset, maxBytes));
		const firstBuffer = Buffer.allocUnsafe(initialWant);
		const { bytesRead } = await handle.read(firstBuffer, 0, initialWant, offset);
		if (bytesRead <= 0) return { kind: "ok", lines: [] };
		const firstChunk = firstBuffer.subarray(0, bytesRead);
		const last = firstChunk.lastIndexOf(0x0a);
		if (last >= 0) {
			const lines: string[] = [];
			let lineStart = 0;
			while (lineStart <= last) {
				const nl = firstChunk.indexOf(0x0a, lineStart);
				if (nl < 0 || nl > last) break;
				const lineSlice = firstChunk.subarray(lineStart, nl);
				try {
					lines.push(strictUtf8Decoder.decode(lineSlice));
				} catch {
					if (lines.length > 0) return { kind: "ok", lines };
					return { kind: "invalid_utf8", offset: offset + lineStart };
				}
				lineStart = nl + 1;
			}
			return { kind: "ok", lines };
		}
		if (!allowExpand || bytesRead < initialWant || offset + bytesRead >= end) {
			return { kind: "ok", lines: [] };
		}
		const chunks: Buffer[] = [firstChunk];
		let pos = offset + bytesRead;
		let step = Math.max(SCAN_CHUNK, Math.min(initialWant, MAX_EXPAND_READ_CHUNK));
		while (pos < end) {
			const toRead = Math.min(end - pos, step);
			const buf = Buffer.allocUnsafe(toRead);
			const { bytesRead: n } = await handle.read(buf, 0, toRead, pos);
			if (n <= 0) return { kind: "ok", lines: [] };
			const slice = buf.subarray(0, n);
			const nl = slice.indexOf(0x0a);
			if (nl >= 0) {
				chunks.push(slice.subarray(0, nl));
				const lineBuf = Buffer.concat(chunks);
				try {
					return { kind: "ok", lines: [strictUtf8Decoder.decode(lineBuf)] };
				} catch {
					return { kind: "invalid_utf8", offset };
				}
			}
			chunks.push(slice);
			pos += n;
			if (n < toRead) return { kind: "ok", lines: [] };
			step = Math.min(MAX_EXPAND_READ_CHUNK, step * 2);
		}
		return { kind: "ok", lines: [] };
	} finally {
		await handle.close();
	}
}

/** Local cursor store under `$PIKA_NODE_HOME/pika/` (`0700` dirs, `0600` files). */
export class IngestStore {
	readonly dir: string;
	readonly streams: string;
	readonly done: string;
	readonly parked: string;

	constructor(dir: string) {
		this.dir = dir;
		this.streams = join(dir, "streams");
		this.done = join(dir, "streams", "done");
		this.parked = join(dir, "spool", "parked");
	}

	async init(): Promise<void> {
		const spool = join(this.dir, "spool");
		for (const d of [this.done, this.parked]) await mkdir(d, { recursive: true, mode: DIR_MODE });
		for (const d of [this.dir, this.streams, this.done, spool, this.parked]) {
			await chmod(d, DIR_MODE).catch(ignoreMissing);
		}
		const cutoff = Date.now() - 60_000;
		for (const d of [this.streams, spool, this.parked]) {
			const entries = await readdir(d, { withFileTypes: true }).catch((e) => (missing(e) ? [] : Promise.reject(e)));
			for (const entry of entries) {
				if (!entry.isFile()) continue;
				const file = join(d, entry.name);
				if (entry.name.endsWith(".tmp")) {
					const info = await stat(file).catch(() => undefined);
					if (info && info.mtimeMs < cutoff) {
						await rm(file, { force: true }).catch(() => undefined);
						continue;
					}
				}
				await chmod(file, FILE_MODE).catch(ignoreMissing);
			}
		}
	}

	private streamFile(dir: string, key: string): string {
		return join(dir, `${encodeURIComponent(key)}.json`);
	}

	private async readJson<T>(file: string): Promise<T | undefined> {
		try {
			return JSON.parse(await readFile(file, "utf8")) as T;
		} catch (error) {
			if (missing(error) || error instanceof SyntaxError) return undefined;
			throw error;
		}
	}

	async loadActiveStreams(): Promise<StreamState[]> {
		const names = await readdir(this.streams).catch((e) => (missing(e) ? [] : Promise.reject(e)));
		const states: StreamState[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const state = await this.readJson<StreamState>(join(this.streams, name));
			if (state && typeof state.key === "string" && typeof state.path === "string" && Number.isSafeInteger(state.length)) {
				states.push(state);
			}
		}
		return states;
	}

	async findStream(key: string): Promise<StreamState | undefined> {
		return (
			(await this.readJson<StreamState>(this.streamFile(this.streams, key))) ??
			(await this.readJson<StreamState>(this.streamFile(this.done, key)))
		);
	}

	saveStream(state: StreamState): Promise<void> {
		return writeAtomicPrivate(this.streamFile(this.streams, state.key), JSON.stringify(state));
	}

	async archiveStream(state: StreamState): Promise<void> {
		await writeAtomicPrivate(this.streamFile(this.done, state.key), JSON.stringify(state));
		await unlink(this.streamFile(this.streams, state.key)).catch(ignoreMissing);
	}

	deleteStream(key: string): Promise<void> {
		return rm(this.streamFile(this.streams, key), { force: true });
	}

	async listParked(): Promise<Map<string, number>> {
		const names = await readdir(this.parked).catch((e) => (missing(e) ? [] : Promise.reject(e)));
		const parked = new Map<string, number>();
		for (const name of names) {
			if (name.endsWith(".tmp")) continue;
			const info = await stat(join(this.parked, name)).catch(() => undefined);
			if (info) parked.set(name, info.size);
		}
		return parked;
	}

	parkDocument(name: string, content: string): Promise<void> {
		return writeAtomicPrivate(join(this.parked, name), content);
	}
}

export class IngestService {
	readonly store: IngestStore;
	readonly ready: Promise<void>;
	#options: IngestServiceOptions;
	#log: (line: string) => void;
	#streams = new Map<string, Stream>();
	#parked = new Map<string, number>();
	#strikes = new Map<string, number>();
	#stagedCache = new Map<string, StagedLineRef>();
	#herderRuns = new Set<string>();
	#spool: Promise<void> = Promise.resolve();
	#flushing?: Promise<void>;
	#again = false;
	#pokeTimer?: ReturnType<typeof setTimeout>;
	#retryTimer?: ReturnType<typeof setTimeout>;
	#scanTimer: ReturnType<typeof setInterval>;
	#scanning = false;
	#failures = 0;
	#budget = MAX_BATCH_BYTES;
	#maxUnits = MAX_BATCH_LINES;
	#acceptedStreak = 0;
	#oneItem = false;
	#bisectQueue: string[] = [];
	#inflight?: ClientRequest;
	#closed = false;
	#lastSuccess?: number;
	#lastError?: string;
	#haltedCredential?: string;
	#haltedReason?: string;
	#herderIdleCloseMs: number;

	constructor(options: IngestServiceOptions) {
		this.#options = options;
		this.#log = options.log ?? (() => {});
		this.#herderIdleCloseMs = Math.max(1, options.herderIdleCloseMs ?? DEFAULT_HERDER_IDLE_CLOSE_MS);
		this.store = new IngestStore(options.dir);
		this.ready = this.#load().catch((error) => this.#noteError(`loading local ingest state: ${errorText(error)}`));
		this.#scanTimer = setInterval(() => {
			this.#scan().catch((error) => this.#noteError(errorText(error)));
		}, options.scanIntervalMs ?? 1_000);
		this.#scanTimer.unref?.();
	}

	get isClosed(): boolean {
		return this.#closed;
	}

	get isHalted(): boolean {
		const server = this.#server();
		if (!this.#haltedReason) return false;
		if (server && this.#haltedCredential && server.credential !== this.#haltedCredential) {
			this.#haltedReason = undefined;
			this.#haltedCredential = undefined;
			return false;
		}
		return true;
	}

	/** Exposes the typed `DaemonIngestIpcBridge` wired into `AgentManager` for zero-token worker IPC. */
	createWorkerBridge(): DaemonIngestIpcBridge {
		return {
			openStream: (params) => {
				void this.openStream({
					key: `session:${params.sessionId}`,
					kind: "session",
					path: params.sessionFile,
					...(params.meta ? { meta: params.meta } : {}),
				});
			},
			setMeta: (params) => {
				void this.setMeta(`session:${params.sessionId}`, params.meta);
			},
			poke: (sessionId) => {
				this.pokeStream(`session:${sessionId}`);
			},
			closeStream: (sessionId) => {
				void this.closeStream(`session:${sessionId}`);
			},
			herderRun: (params) => {
				this.herderRun(params);
			},
			status: async () => this.status(),
		};
	}

	#server(): ServerConfig | undefined {
		try {
			return this.#options.getServer();
		} catch {
			return undefined;
		}
	}

	#noteError(message: string): void {
		this.#lastError = message;
		this.#log(`ingest: ${message}`);
	}

	#retryError(message: string): Outcome {
		this.#noteError(message);
		return "retry";
	}

	#haltUnauthorized(credential: string): Outcome {
		this.#haltedCredential = credential;
		this.#haltedReason = HALTED_401;
		this.#noteError(HALTED_401);
		return "stop";
	}

	#clearTimer(slot: "poke" | "retry"): void {
		if (slot === "poke" && this.#pokeTimer) {
			clearTimeout(this.#pokeTimer);
			this.#pokeTimer = undefined;
		} else if (slot === "retry" && this.#retryTimer) {
			clearTimeout(this.#retryTimer);
			this.#retryTimer = undefined;
		}
	}

	#scheduleFlush(slot: "poke" | "retry", delay: number): void {
		const timer = setTimeout(() => {
			if (slot === "poke") this.#pokeTimer = undefined;
			else this.#retryTimer = undefined;
			void this.flush();
		}, delay);
		timer.unref?.();
		if (slot === "poke") this.#pokeTimer = timer;
		else this.#retryTimer = timer;
	}

	#touchStream(state: StreamState): Promise<void> {
		state.updatedAt = new Date().toISOString();
		return this.store.saveStream(state);
	}

	async #load(): Promise<void> {
		await this.store.init();
		for (const state of await this.store.loadActiveStreams()) {
			if (this.#streams.has(state.key)) continue;
			const stream: Stream = {
				state,
				open: 0,
				gapRetries: 0,
				stagedRetries: 0,
				invalidStagedRetries: 0,
				lastActivityAt: Date.now(),
			};
			this.#streams.set(state.key, stream);
			if (state.kind === "herder-journal") {
				await this.#refreshHerderDocs(stream);
			}
		}
		for (const [name, size] of await this.store.listParked()) {
			this.#parked.set(name, size);
		}
		this.poke(0);
	}

	#task(fn: () => Promise<void>): Promise<void> {
		return (this.#spool = this.#spool
			.then(async () => {
				await this.ready;
				await fn();
			})
			.catch((error) => this.#noteError(errorText(error))));
	}

	openStream(descriptor: { key: string; kind: IngestStreamKind; path: string; meta?: Record<string, unknown> }): Promise<void> {
		return this.#task(async () => {
			let stream = this.#streams.get(descriptor.key);
			if (!stream) {
				const state = (await this.store.findStream(descriptor.key)) ?? {
					key: descriptor.key,
					kind: descriptor.kind,
					path: descriptor.path,
					length: 0,
					updatedAt: new Date().toISOString(),
				};
				stream = {
					state,
					open: 0,
					gapRetries: 0,
					stagedRetries: 0,
					invalidStagedRetries: 0,
					lastActivityAt: Date.now(),
				};
				this.#streams.set(descriptor.key, stream);
			}
			stream.open++;
			stream.lastActivityAt = Date.now();
			stream.state.path = descriptor.path;
			if (descriptor.meta) stream.state.meta = descriptor.meta;
			await this.#touchStream(stream.state);
			this.poke();
		});
	}

	setMeta(key: string, meta: Record<string, unknown>): Promise<void> {
		return this.#task(async () => {
			const stream = this.#streams.get(key);
			if (!stream) return;
			stream.state.meta = meta;
			await this.store.saveStream(stream.state);
			this.poke();
		});
	}

	closeStream(key: string): Promise<void> {
		return this.#task(async () => {
			const stream = this.#streams.get(key);
			if (stream) stream.open = Math.max(0, stream.open - 1);
			this.poke(0);
		});
	}

	pokeStream(key?: string): void {
		if (key && this.#streams.has(key)) {
			this.poke(200);
			return;
		}
		this.poke(200);
	}

	herderRun(params: {
		runId: string;
		journalPath: string;
		goalPath?: string;
		planPath?: string;
		meta?: Record<string, unknown>;
	}): void {
		const { runId, journalPath, goalPath, planPath } = params;
		if (!runId || !journalPath) return;
		const key = `herder:${runId}`;
		const meta: Record<string, unknown> = {
			...(params.meta ?? {}),
			runId,
			...(goalPath ? { goalPath } : {}),
			...(planPath ? { planPath } : {}),
		};
		if (!this.#herderRuns.has(key)) {
			this.#herderRuns.add(key);
			void this.openStream({ key, kind: "herder-journal", path: journalPath, meta });
		}
		void this.#task(async () => {
			const stream = this.#streams.get(key);
			if (!stream) return;
			stream.lastActivityAt = Date.now();
			stream.state.meta = { ...stream.state.meta, ...meta };
			await this.#refreshHerderDocs(stream);
			await this.store.saveStream(stream.state);
			this.poke(0);
		});
	}

	#ackedDocs(state: StreamState, serverUrl: string | undefined): { goal?: string; plan?: string } {
		if (!serverUrl || state.docsUrl !== serverUrl) return {};
		return state.docs ?? {};
	}

	async #refreshHerderDocs(stream: Stream): Promise<void> {
		const serverUrl = this.#server()?.url;
		const acked = this.#ackedDocs(stream.state, serverUrl);
		const meta = stream.state.meta ?? {};
		const entries: Array<["goal" | "plan", unknown]> = [
			["goal", meta.goalPath],
			["plan", meta.planPath],
		];
		const pending: PendingHerderDocs = { ...(stream.pendingDocs ?? {}) };
		const docStats = stream.docStats ?? (stream.docStats = {});
		for (const [field, filePath] of entries) {
			if (typeof filePath !== "string" || !filePath) continue;
			const info = await stat(filePath, { bigint: true }).catch(() => undefined);
			if (!info) {
				delete docStats[field];
				continue;
			}
			const prev = docStats[field];
			const statMatches =
				prev !== undefined &&
				prev.path === filePath &&
				prev.mtimeNs === info.mtimeNs &&
				prev.ctimeNs === info.ctimeNs &&
				prev.size === info.size &&
				prev.ino === info.ino;
			if (statMatches) {
				if (prev.oversized) continue;
				if (prev.sha256 !== undefined) {
					if (prev.sha256 === acked[field]) {
						delete pending[field];
						continue;
					}
					if (pending[field]?.sha256 === prev.sha256) {
						continue;
					}
				}
			}
			const parkName = encodeURIComponent(`${stream.state.key}:${field}.md`);
			if (info.size > BigInt(MAX_INLINE_HERDER_DOC_BYTES) && this.#parked.has(parkName)) {
				docStats[field] = {
					path: filePath,
					mtimeNs: info.mtimeNs,
					ctimeNs: info.ctimeNs,
					size: info.size,
					ino: info.ino,
					oversized: true,
				};
				continue;
			}
			const content = await readFile(filePath, "utf8").catch(() => undefined);
			if (content === undefined) {
				delete docStats[field];
				continue;
			}
			const byteLen = Buffer.byteLength(content, "utf8");
			if (byteLen > MAX_INLINE_HERDER_DOC_BYTES) {
				if (!this.#parked.has(parkName)) {
					await this.store.parkDocument(parkName, content);
					this.#parked.set(parkName, byteLen);
					this.#noteError(`parked ${stream.state.key}:${field}.md (${byteLen} bytes exceeds 256 KiB inline limit)`);
				}
				docStats[field] = {
					path: filePath,
					mtimeNs: info.mtimeNs,
					ctimeNs: info.ctimeNs,
					size: info.size,
					ino: info.ino,
					oversized: true,
				};
				continue;
			}
			const hash = sha256Hex(content);
			docStats[field] = {
				path: filePath,
				mtimeNs: info.mtimeNs,
				ctimeNs: info.ctimeNs,
				size: info.size,
				ino: info.ino,
				sha256: hash,
			};
			if (hash === acked[field]) {
				delete pending[field];
				continue;
			}
			pending[field] = { content, sha256: hash };
		}
		stream.pendingDocs = pending.goal || pending.plan ? pending : undefined;
	}

	poke(delay = 200): void {
		if (this.#closed || this.isHalted) return;
		if (this.#flushing) {
			this.#again = true;
			return;
		}
		if (!this.#retryTimer && !this.#pokeTimer) this.#scheduleFlush("poke", delay);
	}

	async #scan(): Promise<void> {
		if (this.#scanning || this.#closed) return;
		this.#scanning = true;
		try {
			const now = Date.now();
			let shouldPoke = false;
			for (const stream of this.#streams.values()) {
				if (stream.open === 0 || stream.state.stopped) continue;
				const info = await stat(stream.state.path).catch(() => undefined);
				if (info) {
					stream.size = info.size;
					if (info.size > stream.state.length) {
						stream.lastActivityAt = now;
						shouldPoke = true;
						continue;
					}
				}
				if (
					stream.state.kind === "herder-journal" &&
					!stream.pendingDocs &&
					now - stream.lastActivityAt >= this.#herderIdleCloseMs &&
					(!info || info.size === stream.state.length)
				) {
					stream.open = 0;
					shouldPoke = true;
				}
			}
			if (shouldPoke) this.poke(0);
		} finally {
			this.#scanning = false;
		}
	}

	flush(): Promise<void> {
		if (this.#flushing) {
			this.#again = true;
			return this.#flushing;
		}
		this.#clearTimer("poke");
		return (this.#flushing = this.#run()
			.catch((error) => this.#noteError(errorText(error)))
			.then(() => {
				this.#flushing = undefined;
				if (!this.#again) return;
				this.#again = false;
				try {
					this.poke(0);
				} catch (error) {
					this.#noteError(errorText(error));
				}
			}));
	}

	async drain(ms: number): Promise<void> {
		await raceTimeout(
			(async () => {
				await this.ready;
				await this.#spool;
				this.#clearTimer("retry");
				if (this.#flushing) await this.#flushing;
				await this.flush();
			})(),
			ms,
		);
	}

	async stop(): Promise<void> {
		if (!this.#closed) {
			this.#closed = true;
			clearInterval(this.#scanTimer);
			this.#clearTimer("poke");
			this.#clearTimer("retry");
			this.#inflight?.destroy(new Error("pika ingest stopped"));
		}
		await raceTimeout(this.#flushing, 1_000);
		await this.#spool;
	}

	status(): DaemonIngestStatus {
		const server = this.#server();
		let pendingBytes = 0;
		for (const stream of this.#streams.values()) {
			if (!stream.state.stopped && stream.size !== undefined && stream.size > stream.state.length) {
				pendingBytes += stream.size - stream.state.length;
			}
			if (stream.pendingDocs?.goal) pendingBytes += Buffer.byteLength(stream.pendingDocs.goal.content, "utf8");
			if (stream.pendingDocs?.plan) pendingBytes += Buffer.byteLength(stream.pendingDocs.plan.content, "utf8");
		}
		let state: DaemonIngestStatus["state"] = "idle";
		if (!server) state = "disabled";
		else if (this.isHalted) state = "halted";
		else if (this.#flushing) state = "uploading";
		else if (this.#retryTimer) state = "offline";
		return {
			enabled: Boolean(server),
			...(server?.url ? { serverUrl: server.url } : {}),
			state,
			pendingBytes,
			trackedStreams: this.#streams.size,
			...(this.#lastSuccess !== undefined ? { lastUploadedAt: this.#lastSuccess } : {}),
			...(this.#lastError ? { lastError: this.#lastError } : {}),
		};
	}

	async #run(): Promise<void> {
		await this.ready;
		await this.#spool;
		while (!this.#closed && !this.isHalted) {
			const server = this.#server();
			if (!server) return;
			const batch = await this.#build(server);
			if (!batch) {
				await this.#archive();
				return;
			}
			const outcome = await this.#send(server, batch);
			if (outcome === "stop") return;
			if (outcome === "retry") {
				this.#failures++;
				if (!this.#closed && !this.#retryTimer) {
					this.#scheduleFlush("retry", Math.min(60_000, 500 * 2 ** (this.#failures - 1)));
				}
				return;
			}
		}
	}

	async #stopStream(state: StreamState, reason: string, opts?: { note?: boolean; touch?: boolean }): Promise<void> {
		state.stopped = reason;
		await (opts?.touch ? this.#touchStream(state) : this.store.saveStream(state));
		if (opts?.note) this.#noteError(`${state.key}: ${reason}`);
	}

	async #build(server: ServerConfig): Promise<Batch | undefined> {
		const batch: Batch = { streams: [], ends: new Map(), units: 0 };
		let size = BATCH_OVERHEAD;
		let solo: (() => Promise<void>) | undefined;
		const oversized = (bytes: number) => BATCH_OVERHEAD + bytes > this.#budget;
		const room = (bytes: number) =>
			!(this.#oneItem && batch.units > 0) && batch.units < this.#maxUnits && size + bytes <= this.#budget;
		const add = (bytes: number, item: NonNullable<Batch["first"]>, units = 1) => {
			size += bytes;
			batch.units += units;
			batch.first ??= item;
		};

		const inlineDocsFor = (stream: Stream): { goalMd?: string; planMd?: string; docHashes?: { goal?: string; plan?: string }; extraBytes: number } => {
			const acked = this.#ackedDocs(stream.state, server.url);
			let goalMd: string | undefined;
			let planMd: string | undefined;
			let docHashes: { goal?: string; plan?: string } | undefined;
			let extraBytes = 0;
			if (stream.pendingDocs?.goal && stream.pendingDocs.goal.sha256 !== acked.goal) {
				goalMd = stream.pendingDocs.goal.content;
				docHashes = { ...docHashes, goal: stream.pendingDocs.goal.sha256 };
				extraBytes += jsonBytes(goalMd) + 16;
			}
			if (stream.pendingDocs?.plan && stream.pendingDocs.plan.sha256 !== acked.plan) {
				planMd = stream.pendingDocs.plan.content;
				docHashes = { ...docHashes, plan: stream.pendingDocs.plan.sha256 };
				extraBytes += jsonBytes(planMd) + 16;
			}
			return { ...(goalMd !== undefined ? { goalMd } : {}), ...(planMd !== undefined ? { planMd } : {}), ...(docHashes ? { docHashes } : {}), extraBytes };
		};

		const pushStream = (
			stream: Stream,
			to: number,
			sentBytes: number,
			units: number,
			fields: Pick<BatchStream, "lines" | "pendingStage">,
			docs: ReturnType<typeof inlineDocsFor>,
		) => {
			const { state } = stream;
			batch.streams.push({
				key: state.key,
				kind: state.kind,
				offset: state.length,
				path: state.path,
				...(state.meta ? { meta: state.meta } : {}),
				...fields,
				...(docs.goalMd !== undefined ? { goalMd: docs.goalMd } : {}),
				...(docs.planMd !== undefined ? { planMd: docs.planMd } : {}),
				...(docs.docHashes ? { docHashes: docs.docHashes } : {}),
			});
			batch.ends.set(state.key, to);
			const hasDocsOnly = fields.lines.length === 0 && !fields.pendingStage && Boolean(docs.docHashes);
			add(sentBytes, { key: state.key, offset: state.length, ...(hasDocsOnly ? { hasDocsOnly: true } : {}) }, units);
		};

		const stageThreshold = this.#options.stageLineThresholdBytes ?? STAGE_LINE_THRESHOLD_BYTES;
		const maxStaged = this.#options.maxStagedLineBytes ?? MAX_STAGED_LINE_BYTES;

		const processStream = async (stream: Stream): Promise<void> => {
			const { state } = stream;
			if (state.stopped) return;
			if (state.kind === "herder-journal" && !stream.pendingDocs) {
				await this.#refreshHerderDocs(stream);
			}
			const docs = inlineDocsFor(stream);
			const hasPendingDocs = Boolean(docs.docHashes);
			const info = await stat(state.path).catch(() => undefined);
			if (!info) {
				if (hasPendingDocs) {
					const bytes = STREAM_OVERHEAD + jsonBytes(state.path) + (state.meta ? jsonBytes(state.meta) : 0) + docs.extraBytes;
					if (oversized(bytes)) {
						solo ??= async () => pushStream(stream, state.length, bytes, 1, { lines: [] }, docs);
					} else if (room(bytes)) {
						pushStream(stream, state.length, bytes, 1, { lines: [] }, docs);
					}
				}
				return;
			}
			stream.size = info.size;
			if (info.size < state.length) {
				await this.#stopStream(
					state,
					`the source file is shorter (${info.size} bytes) than the uploaded length (${state.length} bytes)`,
				);
				return;
			}
			const overhead = STREAM_OVERHEAD + jsonBytes(state.path) + (state.meta ? jsonBytes(state.meta) : 0) + docs.extraBytes;
			if (info.size === state.length) {
				if (hasPendingDocs) {
					if (oversized(overhead)) {
						solo ??= async () => pushStream(stream, state.length, overhead, 1, { lines: [] }, docs);
					} else if (room(overhead)) {
						pushStream(stream, state.length, overhead, 1, { lines: [] }, docs);
					}
				}
				return;
			}
			// Unblock Herder streams carrying goalMd + planMd when `#budget` shrunk to MIN_BATCH_BYTES (256 KiB),
			// while NEVER emitting `{ lines: [] }` with no docHashes (`RFC-009` §6.1 `4A.1`).
			if (hasPendingDocs && oversized(overhead)) {
				solo ??= async () => pushStream(stream, state.length, overhead, 1, { lines: [] }, docs);
				return;
			}
			if (!room(overhead)) return;

			if (info.size - state.length >= stageThreshold) {
				const measured = await measureNextLine(state.path, state.length, info.size, maxStaged);
				if (measured.kind === "incomplete") {
					if (hasPendingDocs && room(overhead)) pushStream(stream, state.length, overhead, 1, { lines: [] }, docs);
					return;
				}
				if (measured.kind === "too_large") {
					await this.#stopStream(
						state,
						`the line at byte ${state.length} exceeds the ${Math.round(maxStaged / (1024 * 1024))} MiB staged-line limit`,
						{ note: true, touch: true },
					);
					return;
				}
				if (measured.totalBytes >= stageThreshold) {
					solo ??= async () =>
						pushStream(
							stream,
							state.length + measured.totalBytes,
							overhead + 256,
							1,
							{ lines: [], pendingStage: { path: state.path, offset: state.length, rawBytes: measured.totalBytes } },
							docs,
						);
					return;
				}
			}

			const readRes = await readLines(
				state.path,
				state.length,
				Math.min(info.size, state.length + stageThreshold + 1),
				Math.max(1, Math.min(stageThreshold, this.#budget - size - overhead)),
				batch.units === 0,
			);
			if (readRes.kind === "invalid_utf8") {
				await this.#stopStream(
					state,
					`invalid UTF-8 at byte ${readRes.offset}`,
					{ note: true, touch: true },
				);
				return;
			}
			const { lines } = readRes;
			const taken: string[] = [];
			let end = state.length;
			let bytes = overhead;
			for (const line of lines) {
				const lineBytes = jsonBytes(line) + 1;
				if (!room(bytes + lineBytes) || batch.units + taken.length >= this.#maxUnits || (this.#oneItem && taken.length)) {
					break;
				}
				taken.push(line);
				bytes += lineBytes;
				end += Buffer.byteLength(line, "utf8") + 1;
			}
			if (taken.length) {
				pushStream(stream, end, bytes, taken.length, { lines: taken }, docs);
				return;
			}
			const first = lines[0];
			if (first !== undefined) {
				const firstJsonBytes = overhead + jsonBytes(first) + 1;
				if (BATCH_OVERHEAD + firstJsonBytes > MAX_BATCH_BYTES) {
					const wireBytes = Buffer.byteLength(first, "utf8") + 1;
					if (wireBytes <= maxStaged) {
						solo ??= async () =>
							pushStream(
								stream,
								state.length + wireBytes,
								overhead + 256,
								1,
								{ lines: [], pendingStage: { path: state.path, offset: state.length, rawBytes: wireBytes } },
								docs,
							);
					} else {
						await this.#stopStream(
							state,
							`the line at byte ${state.length} exceeds the ${Math.round(maxStaged / (1024 * 1024))} MiB staged-line limit`,
							{ note: true, touch: true },
						);
					}
					return;
				}
				if (oversized(firstJsonBytes)) {
					solo ??= async () =>
						pushStream(
							stream,
							state.length + Buffer.byteLength(first, "utf8") + 1,
							firstJsonBytes,
							1,
							{ lines: [first] },
							docs,
						);
					return;
				}
			}
			if (hasPendingDocs && room(overhead)) {
				pushStream(stream, state.length, overhead, 1, { lines: [] }, docs);
			}
		};

		if (this.#bisectQueue.length > 0) {
			while (this.#bisectQueue.length > 0) {
				const headKey = this.#bisectQueue[0]!;
				const stream = this.#streams.get(headKey);
				if (stream && !stream.state.stopped) {
					await processStream(stream);
				}
				if (batch.units > 0 || solo !== undefined) {
					break;
				}
				this.#bisectQueue.shift();
			}
		}

		if (batch.units === 0 && solo === undefined && this.#bisectQueue.length === 0) {
			for (const stream of this.#streams.values()) {
				if (batch.streams.length >= MAX_INGEST_BATCH_STREAMS || batch.units >= this.#maxUnits) {
					break;
				}
				await processStream(stream);
			}
		}

		if (!batch.units && solo) await solo();
		return batch.units ? batch : undefined;
	}

	#httpSend(opts: {
		url: string;
		method: "POST" | "PUT";
		headers: OutgoingHttpHeaders;
		write: (request: ClientRequest) => (() => void) | undefined;
		onEnd?: () => string | undefined;
	}): Promise<{ status: number; text: string; computedSha256?: string }> {
		return new Promise((resolve, reject) => {
			const url = new URL(opts.url);
			let cleanup: (() => void) | undefined;
			const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
				url,
				{ method: opts.method, timeout: REQUEST_TIMEOUT_MS, headers: opts.headers },
				(response) => {
					const chunks: Buffer[] = [];
					response.on("data", (chunk: Buffer) => chunks.push(chunk));
					response.on("end", () => {
						cleanup?.();
						resolve({
							status: response.statusCode ?? 0,
							text: Buffer.concat(chunks).toString("utf8"),
							computedSha256: opts.onEnd?.(),
						});
					});
					response.on("error", reject);
				},
			);
			this.#inflight = request;
			request.on("socket", (socket) => socket.unref());
			request.on("timeout", () => request.destroy(new Error(`no response within ${REQUEST_TIMEOUT_MS / 1000} s`)));
			request.on("error", reject);
			request.on("close", () => {
				cleanup?.();
				if (this.#inflight === request) this.#inflight = undefined;
			});
			cleanup = opts.write(request);
		});
	}

	#postBatch(server: ServerConfig, body: Buffer): Promise<{ status: number; text: string }> {
		if (this.#options.transport) return this.#options.transport.postBatch(server.url, server.credential, body);
		return this.#httpSend({
			url: `${server.url.replace(/\/+$/, "")}/api/node/ingest/batch`,
			method: "POST",
			headers: {
				Authorization: `Bearer ${server.credential}`,
				"Content-Type": "application/json",
				"Content-Encoding": "gzip",
				"Content-Length": body.length,
			},
			write: (req) => {
				req.end(body);
				return undefined;
			},
		});
	}

	#putStageLine(req: StageLineRequest): Promise<{ status: number; text: string; computedSha256?: string }> {
		if (this.#options.transport) return this.#options.transport.stageLine(req);
		const hash = createHash("sha256");
		let digested = false;
		return this.#httpSend({
			url: `${req.url.replace(/\/+$/, "")}/api/node/ingest/stage-line`,
			method: "PUT",
			headers: {
				Authorization: `Bearer ${req.token}`,
				"Content-Type": "application/octet-stream",
				"Content-Length": req.rawBytes,
				"X-Pika-Stream-Key": req.streamKey,
				"X-Pika-Offset": String(req.offset),
			},
			onEnd: () => (digested ? undefined : ((digested = true), hash.digest("hex"))),
			write: (request) => {
				if (req.rawBytes <= 0) {
					request.end();
					return undefined;
				}
				const source = createReadStream(req.path, {
					start: req.offset,
					end: req.offset + req.rawBytes - 1,
					highWaterMark: SCAN_CHUNK,
				});
				source.on("data", (chunk: Buffer | string) => {
					if (!digested) hash.update(chunk);
				});
				source.on("error", (error) => request.destroy(error));
				source.pipe(request);
				return () => source.destroy();
			},
		});
	}

	async #stageStream(server: ServerConfig, stream: BatchStream): Promise<Outcome | undefined> {
		const pending = stream.pendingStage!;
		const cacheKey = `${stream.key}:${stream.offset}`;
		let staged = this.#stagedCache.get(cacheKey);
		if (!staged) {
			let res: { status: number; text: string; computedSha256?: string };
			try {
				res = await this.#putStageLine({
					url: server.url,
					token: server.credential,
					streamKey: stream.key,
					offset: stream.offset,
					path: pending.path,
					rawBytes: pending.rawBytes,
				});
			} catch (error) {
				return this.#closed ? "stop" : this.#retryError(`stage-line failed: ${errorText(error)}`);
			}
			if (this.#closed) return "stop";
			if (res.status === 401) return this.#haltUnauthorized(server.credential);
			if (res.status === 413) return this.#tooLargeItem({ key: stream.key, offset: stream.offset });
			if (res.status === 400) {
				const parsedErr = parseJsonObject(res.text) ?? {};
				const errCode = typeof parsedErr.error === "string" ? parsedErr.error : "bad_request";
				const target = this.#streams.get(stream.key);
				if (target) {
					if (errCode === "invalid_staged_utf8") {
						await this.#stopStream(
							target.state,
							`stage-line rejected invalid UTF-8 at byte ${stream.offset}`,
							{ note: true, touch: true },
						);
						if (this.#bisectQueue[0] === stream.key) this.#bisectQueue.shift();
						return "progress";
					}
					if (errCode === "invalid_staged_line") {
						const maxStaged = this.#options.maxStagedLineBytes ?? MAX_STAGED_LINE_BYTES;
						if (++target.invalidStagedRetries <= 1) {
							const info = await stat(target.state.path).catch(() => undefined);
							if (!info) return "progress";
							const measured = await measureNextLine(target.state.path, target.state.length, info.size, maxStaged);
							if (measured.kind === "incomplete") return "progress";
							if (measured.kind === "line" && measured.totalBytes !== pending.rawBytes) {
								return "progress";
							}
						}
						await this.#stopStream(
							target.state,
							`stage-line rejected line at byte ${stream.offset} (${errCode})`,
							{ note: true, touch: true },
						);
						if (this.#bisectQueue[0] === stream.key) this.#bisectQueue.shift();
						return "progress";
					}
					await this.#stopStream(
						target.state,
						`stage-line rejected line at byte ${stream.offset} (${errCode})`,
						{ note: true, touch: true },
					);
					if (this.#bisectQueue[0] === stream.key) this.#bisectQueue.shift();
				}
				return "progress";
			}
			if (res.status !== 200 && res.status !== 201) {
				return this.#retryError(`stage-line answered ${res.status}${res.text ? `: ${res.text.slice(0, 200)}` : ""}`);
			}
			const parsed = parseJsonObject(res.text) ?? {};
			const stagedKey = typeof parsed.stagedKey === "string" ? parsed.stagedKey.trim() : "";
			const rawBytes =
				typeof parsed.rawBytes === "number" && Number.isSafeInteger(parsed.rawBytes) && parsed.rawBytes > 0
					? parsed.rawBytes
					: undefined;
			const digest = typeof parsed.sha256 === "string" && parsed.sha256.trim() ? parsed.sha256.trim() : (res.computedSha256 ?? "");
			if (!stagedKey || !digest || rawBytes === undefined || rawBytes <= 0) {
				return this.#retryError(`${server.url} answered ${res.status} to stage-line without { stagedKey, rawBytes, sha256 }`);
			}
			staged = { stagedKey, rawBytes, sha256: digest };
			this.#stagedCache.set(cacheKey, staged);
		}
		stream.stagedLines = [staged];
		return undefined;
	}

	async #send(server: ServerConfig, batch: Batch): Promise<Outcome> {
		for (const stream of batch.streams) {
			if (!stream.pendingStage) continue;
			const outcome = await this.#stageStream(server, stream);
			if (outcome) return outcome;
		}
		const wireStreams: IngestStreamWire[] = batch.streams.map(({ pendingStage: _p, docHashes: _d, ...wire }) => wire);
		const body = JSON.stringify({
			client: {
				host: hostname(),
				pikaVersion: VERSION,
				...(this.#options.piVersion ? { piVersion: this.#options.piVersion } : {}),
			},
			streams: wireStreams,
		});
		let response: { status: number; text: string };
		try {
			const compressed = await gzipAsync(body);
			if (this.#closed) return "stop";
			response = await this.#postBatch(server, compressed);
		} catch (error) {
			return this.#closed ? "stop" : this.#retryError(`upload failed: ${errorText(error)}`);
		}
		if (this.#closed) return "stop";
		const parsed = parseJsonObject(response.text) ?? {};
		const details = isRecord(parsed.details) ? parsed.details : undefined;
		const errCode = typeof parsed.error === "string" ? parsed.error : undefined;
		const errKey =
			typeof details?.key === "string"
				? details.key
				: typeof parsed.key === "string"
					? parsed.key
					: undefined;
		const errStagedKey =
			typeof details?.stagedKey === "string"
				? details.stagedKey
				: typeof parsed.stagedKey === "string"
					? parsed.stagedKey
					: undefined;
		const errLength =
			typeof details?.length === "number"
				? details.length
				: typeof parsed.length === "number"
					? parsed.length
					: undefined;

		const findStagedBatchStream = (): BatchStream | undefined => {
			if (errStagedKey) {
				const matched = batch.streams.find((bs) => bs.stagedLines?.some((sl) => sl.stagedKey === errStagedKey));
				if (matched) return matched;
			}
			const stagedStreams = batch.streams.filter((bs) => (bs.stagedLines?.length ?? 0) > 0);
			return stagedStreams.length === 1 ? stagedStreams[0] : undefined;
		};

		const queueBisectOrHaltSingle = async (reason: string): Promise<Outcome> => {
			if (batch.streams.length > 1) {
				for (const bs of batch.streams) {
					if (!this.#bisectQueue.includes(bs.key)) this.#bisectQueue.push(bs.key);
				}
				return "progress";
			}
			const sole = batch.streams[0];
			if (sole) {
				const st = this.#streams.get(sole.key);
				if (st) await this.#stopStream(st.state, reason, { note: true, touch: true });
				if (this.#bisectQueue[0] === sole.key) this.#bisectQueue.shift();
			}
			return "progress";
		};

		if (response.status === 200) {
			return isRecord(parsed.streams)
				? this.#accepted(server, batch, parsed)
				: this.#retryError(`${server.url} answered 200 without an ingest result; it may not be a pika server`);
		}
		if (response.status === 401) return this.#haltUnauthorized(server.credential);
		if (
			(response.status === 404 && errCode === "staged_line_not_found") ||
			(response.status === 409 && errCode === "staged_line_mismatch")
		) {
			const targetBs = findStagedBatchStream();
			if (targetBs) {
				this.#stagedCache.delete(`${targetBs.key}:${targetBs.offset}`);
				const target = this.#streams.get(targetBs.key);
				if (target) {
					if (++target.stagedRetries <= 3) {
						return "progress";
					}
					await this.#stopStream(
						target.state,
						`staged line at byte ${targetBs.offset} failed after ${target.stagedRetries} attempts (${errCode})`,
						{ note: true, touch: true },
					);
					if (this.#bisectQueue[0] === targetBs.key) this.#bisectQueue.shift();
					return "progress";
				}
			}
			return this.#retryError(`server answered ${response.status} (${errCode})`);
		}
		if (response.status === 400) {
			const stagedBs = findStagedBatchStream();
			if (stagedBs) this.#stagedCache.delete(`${stagedBs.key}:${stagedBs.offset}`);
			const targetKey = errKey ?? stagedBs?.key;
			if (targetKey) {
				const target = this.#streams.get(targetKey);
				if (target) {
					await this.#stopStream(
						target.state,
						`server rejected stream (${errCode ?? "bad_request"})${response.text ? `: ${response.text.slice(0, 160)}` : ""}`,
						{ note: true, touch: true },
					);
					if (this.#bisectQueue[0] === targetKey) this.#bisectQueue.shift();
					return "progress";
				}
			}
			return queueBisectOrHaltSingle(
				`server rejected batch (${errCode ?? "bad_request"})${response.text ? `: ${response.text.slice(0, 160)}` : ""}`,
			);
		}
		if (response.status === 409 && errCode === "storage_inconsistency") {
			if (errKey) {
				const stream = this.#streams.get(errKey);
				if (stream) {
					await this.#stopStream(
						stream.state,
						`storage inconsistency reported by server for ${errKey}`,
						{ note: true, touch: true },
					);
					if (this.#bisectQueue[0] === errKey) this.#bisectQueue.shift();
					return "progress";
				}
			}
			return queueBisectOrHaltSingle("storage inconsistency reported by server");
		}
		if (response.status === 409 && errKey !== undefined && errLength !== undefined) {
			const stream = this.#streams.get(errKey);
			if (!stream) return this.#retryError(`unexpected 409 for ${errKey}`);
			if (errCode === "gap" && errLength < stream.state.length && ++stream.gapRetries <= 3) {
				stream.state.length = errLength;
				await this.#touchStream(stream.state);
			} else {
				const reason =
					errCode === "gap"
						? `the server keeps reporting a gap at ${errLength} bytes`
						: `conflict: the server's first ${errLength} bytes differ from the local file`;
				await this.#stopStream(stream.state, reason, { note: true, touch: true });
				if (this.#bisectQueue[0] === errKey) this.#bisectQueue.shift();
			}
			return "progress";
		}
		if (response.status === 409 && errCode !== "reprepare") {
			return queueBisectOrHaltSingle(
				`server rejected batch with 409 (${errCode ?? "conflict"})`,
			);
		}
		if (response.status === 413) return this.#tooLarge(batch);
		return this.#retryError(`server answered ${response.status}${response.text ? `: ${response.text.slice(0, 200)}` : ""}`);
	}

	async #tooLarge(batch: Batch): Promise<Outcome> {
		this.#acceptedStreak = 0;
		if (batch.units > 1) {
			this.#maxUnits = Math.max(1, Math.floor(batch.units / 2));
			if (this.#budget > MIN_BATCH_BYTES) this.#budget = Math.max(MIN_BATCH_BYTES, Math.floor(this.#budget / 2));
			else if (this.#maxUnits <= 1) this.#oneItem = true;
			return "progress";
		}
		return this.#tooLargeItem(batch.first!);
	}

	async #tooLargeItem(item: NonNullable<Batch["first"]>): Promise<Outcome> {
		const id = `line:${item.key}:${item.offset}`;
		const strikes = (this.#strikes.get(id) ?? 0) + 1;
		if (strikes < 3) {
			this.#strikes.set(id, strikes);
			return this.#retryError(`the server refused ${id} as too large (413)`);
		}
		this.#strikes.delete(id);
		this.#failures = 0;
		this.#stagedCache.delete(`${item.key}:${item.offset}`);
		const stream = this.#streams.get(item.key);
		if (stream) {
			if (item.hasDocsOnly) {
				stream.pendingDocs = undefined;
				this.#noteError(`dropped oversized inline Herder documents for ${item.key} (413)`);
			} else {
				await this.#stopStream(stream.state, `the line at byte ${item.offset} is larger than the server accepts (413)`, {
					note: true,
					touch: true,
				});
			}
		}
		return "progress";
	}

	async #accepted(server: ServerConfig, batch: Batch, body: Record<string, unknown>): Promise<Outcome> {
		this.#failures = 0;
		this.#oneItem = false;
		this.#lastSuccess = Date.now();
		let progressed = false;
		const lengths = body.streams as Record<string, { length?: unknown }>;
		for (const item of batch.streams) {
			const stream = this.#streams.get(item.key);
			if (!stream) continue;
			this.#strikes.delete(`line:${item.key}:${item.offset}`);
			this.#stagedCache.delete(`${item.key}:${item.offset}`);
			const reported = lengths[item.key]?.length;
			const length = typeof reported === "number" ? reported : batch.ends.get(item.key)!;
			if (length !== stream.state.length) progressed = true;
			stream.state.length = length;
			stream.lastActivityAt = Date.now();
			stream.gapRetries = 0;
			stream.stagedRetries = 0;
			stream.invalidStagedRetries = 0;
			if (
				stream.state.kind === "herder-journal" &&
				stream.open > 0 &&
				item.lines.some((line) => line.includes('"run.finished"') && parseJsonObject(line)?.t === "run.finished")
			) {
				stream.open = 0;
			}
			if (item.docHashes) {
				progressed = true;
				const prevDocs = this.#ackedDocs(stream.state, server.url);
				stream.state.docs = {
					...prevDocs,
					...(item.docHashes.goal ? { goal: item.docHashes.goal } : {}),
					...(item.docHashes.plan ? { plan: item.docHashes.plan } : {}),
				};
				stream.state.docsUrl = server.url;
				if (stream.pendingDocs) {
					if (item.docHashes.goal && stream.pendingDocs.goal?.sha256 === item.docHashes.goal) {
						delete stream.pendingDocs.goal;
					}
					if (item.docHashes.plan && stream.pendingDocs.plan?.sha256 === item.docHashes.plan) {
						delete stream.pendingDocs.plan;
					}
					if (!stream.pendingDocs.goal && !stream.pendingDocs.plan) {
						stream.pendingDocs = undefined;
					}
				}
			}
			await this.#touchStream(stream.state);
		}
		if (!progressed) return this.#retryError("the server accepted a batch without advancing any stream");
		if (batch.streams.length === 1 && this.#bisectQueue[0] === batch.streams[0]?.key) {
			this.#bisectQueue.shift();
		}
		if ((this.#budget < MAX_BATCH_BYTES || this.#maxUnits < MAX_BATCH_LINES) && ++this.#acceptedStreak >= BUDGET_RECOVERY_STREAK) {
			this.#budget = Math.min(MAX_BATCH_BYTES, this.#budget + BUDGET_RECOVERY_STEP);
			this.#maxUnits = Math.min(MAX_BATCH_LINES, Math.max(this.#maxUnits * 2, this.#maxUnits + 1));
			this.#acceptedStreak = 0;
		}
		return "progress";
	}

	async #archive(): Promise<void> {
		const now = Date.now();
		for (const stream of [...this.#streams.values()]) {
			const { state } = stream;
			if (state.stopped || stream.pendingDocs) continue;
			if (stream.open > 0 && (state.kind !== "herder-journal" || now - stream.lastActivityAt < this.#herderIdleCloseMs)) {
				continue;
			}
			const info = await stat(state.path).catch(() => undefined);
			if (info && info.size !== state.length) continue;
			stream.open = 0;
			this.#streams.delete(state.key);
			this.#herderRuns.delete(state.key);
			if (!info && state.length === 0) await this.store.deleteStream(state.key);
			else await this.store.archiveStream(state);
		}
	}
}
