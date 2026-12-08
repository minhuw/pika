import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { type ClientRequest, request as httpRequest, type OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { hostname } from "node:os";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { Store, type StreamKind, type StreamState } from "./store.ts";
import { errorText, isRecord, omitUndefined, parseJsonObject, raceTimeout, sha256, unrefTimer } from "./util.ts";

export const PIKA_VERSION = "0.4.0";
export const MAX_BATCH_BYTES = 8 * 1024 * 1024 - 64 * 1024;
export const STAGE_LINE_THRESHOLD_BYTES = 8 * 1024 * 1024;
export const MAX_STAGED_LINE_BYTES = 32 * 1024 * 1024;
export const BUDGET_RECOVERY_STREAK = 10;
export const BUDGET_RECOVERY_STEP = 1024 * 1024;

const SCAN_CHUNK = 256 * 1024;
const MIN_BATCH_BYTES = 256 * 1024;
const BATCH_OVERHEAD = 512;
const STREAM_OVERHEAD = 256;
const REQUEST_TIMEOUT_MS = 30_000;
const HALTED_401 = "the server rejected the token (401); uploads stopped until credentials update or a new session starts";

const gzipAsync = promisify(gzip);

export interface StagedLineRef { stagedKey: string; rawBytes: number; sha256: string }
export interface StageLineRequest { url: string; token: string; streamKey: string; offset: number; path: string; rawBytes: number }
export interface UploaderTransport {
	postBatch(url: string, token: string, body: Buffer): Promise<{ status: number; text: string }>;
	stageLine(request: StageLineRequest): Promise<{ status: number; text: string }>;
}
export interface UploaderOptions {
	url: string; token: string; dir: string; piVersion?: string;
	stageLineThresholdBytes?: number; maxStagedLineBytes?: number; transport?: UploaderTransport;
}
export interface UploaderStatus {
	url: string; queuedItems: number; queuedBytes: number; parked: { items: number; bytes: number; dir: string };
	lastSuccess?: string; lastError?: string; halted?: string; stoppedStreams: { key: string; reason: string }[];
}
export interface StreamDescriptor { key: string; kind: StreamKind; path: string; meta?: Record<string, unknown> }
export type MeasuredLine = { kind: "incomplete" } | { kind: "line"; lineBytes: number; totalBytes: number } | { kind: "too_large"; seenBytes: number };

type Stream = { state: StreamState; open: number; size?: number; gapRetries: number };
type PendingDocument = { key: string; kind: "herder-goal" | "herder-plan"; runId: string; content: string; sha256: string; streamKey: string };
type Item = { kind: "line"; key: string; offset: number } | { kind: "document"; key: string };
type BatchStream = StreamDescriptor & { offset: number; lines: string[]; stagedLines?: StagedLineRef[]; pendingStage?: { path: string; offset: number; rawBytes: number } };
type Batch = { streams: BatchStream[]; ends: Map<string, number>; documents: PendingDocument[]; units: number; first?: Item };
type Outcome = "progress" | "retry" | "stop";

/** Streams `[offset, end)` in bounded chunks to measure the next newline-terminated line without buffering it. */
export async function measureNextLine(path: string, offset: number, end: number, maxBytes = MAX_STAGED_LINE_BYTES): Promise<MeasuredLine> {
	if (end <= offset) return { kind: "incomplete" };
	const handle = await open(path, "r");
	try {
		const buf = Buffer.allocUnsafe(SCAN_CHUNK);
		let pos = offset;
		const limit = Math.min(end, offset + maxBytes + 1);
		while (pos < limit) {
			const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, limit - pos), pos);
			if (bytesRead <= 0) return { kind: "incomplete" };
			const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
			if (nl >= 0) {
				const lineBytes = pos - offset + nl;
				return lineBytes > maxBytes ? { kind: "too_large", seenBytes: lineBytes } : { kind: "line", lineBytes, totalBytes: lineBytes + 1 };
			}
			pos += bytesRead;
		}
		return pos - offset > maxBytes ? { kind: "too_large", seenBytes: pos - offset } : { kind: "incomplete" };
	} finally { await handle.close(); }
}

/** Reads complete newline-terminated lines between `offset` and `end`. */
export async function readLines(path: string, offset: number, end: number, maxBytes: number): Promise<string[]> {
	const handle = await open(path, "r");
	try {
		let want = Math.max(1, Math.min(end - offset, maxBytes));
		for (;;) {
			const buffer = Buffer.alloc(want);
			const { bytesRead } = await handle.read(buffer, 0, want, offset);
			const chunk = buffer.subarray(0, bytesRead);
			const last = chunk.lastIndexOf(0x0a);
			if (last >= 0) return chunk.subarray(0, last).toString("utf8").split("\n");
			if (bytesRead < want || offset + bytesRead >= end) return [];
			want = Math.min(end - offset, want * 2);
		}
	} finally { await handle.close(); }
}

export const clientInfo = (piVersion?: string) => omitUndefined({ host: hostname(), pikaVersion: PIKA_VERSION, piVersion: piVersion || undefined });
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const itemId = (item: Item) => (item.kind === "line" ? `line:${item.key}:${item.offset}` : `document:${item.key}`);

/** Process-wide uploader: streams session/herder JSONL files by cursor and uploads Herder documents. */
export class Uploader {
	readonly store: Store;
	readonly ready: Promise<void>;
	private readonly streams = new Map<string, Stream>();
	private readonly parked = new Map<string, number>();
	private readonly strikes = new Map<string, number>();
	private readonly stagedCache = new Map<string, StagedLineRef>();
	private readonly documents = new Map<string, PendingDocument>();
	private readonly herderRuns = new Set<string>();
	private spool: Promise<void> = Promise.resolve();
	private flushing?: Promise<void>;
	private again = false;
	private pokeTimer?: ReturnType<typeof setTimeout>;
	private retryTimer?: ReturnType<typeof setTimeout>;
	private readonly scanTimer: ReturnType<typeof setInterval>;
	private scanning = false;
	private failures = 0;
	private budget = MAX_BATCH_BYTES;
	private acceptedStreak = 0;
	private oneItem = false;
	private inflight?: ClientRequest;
	private closed = false;
	private lastSuccess?: number;
	private lastError?: { at: number; message: string };
	private halted?: string;

	constructor(readonly options: UploaderOptions, previous?: Uploader) {
		this.store = new Store(options.dir);
		this.ready = this.load(previous).catch((error) => this.noteError(`loading local state: ${errorText(error)}`));
		this.scanTimer = unrefTimer(setInterval(() => { this.scan().catch((e) => this.noteError(errorText(e))); }, 1_000));
	}

	get isClosed(): boolean { return this.closed; }
	get isHalted(): boolean { return this.halted !== undefined; }
	noteError(message: string): void { this.lastError = { at: Date.now(), message }; }

	private retryError(message: string): Outcome { this.noteError(message); return "retry"; }
	private haltUnauthorized(): Outcome { this.halted = HALTED_401; this.noteError(this.halted); return "stop"; }
	private clearTimer(slot: "pokeTimer" | "retryTimer"): void { clearTimeout(this[slot]); this[slot] = undefined; }
	private scheduleFlush(slot: "pokeTimer" | "retryTimer", delay: number): void {
		this[slot] = unrefTimer(setTimeout(() => { this[slot] = undefined; void this.flush(); }, delay));
	}
	private touchStream(state: StreamState): Promise<void> {
		state.updatedAt = new Date().toISOString();
		return this.store.saveStream(state);
	}

	private async load(previous?: Uploader): Promise<void> {
		if (previous) { await previous.stop(); await previous.ready; }
		await this.store.init();
		for (const state of await this.store.loadActiveStreams()) {
			if (this.streams.has(state.key)) continue;
			this.streams.set(state.key, { state, open: 0, gapRetries: 0 });
			if (state.kind === "herder-journal") this.queueDocuments(state);
		}
		for (const [key, { open }] of previous?.streams ?? []) {
			const stream = this.streams.get(key);
			if (!stream) continue;
			stream.open += open;
			if (previous!.herderRuns.has(key)) this.herderRuns.add(key);
		}
		for (const [name, size] of await this.store.listParked()) this.parked.set(name, size);
		this.poke(0);
	}

	private task(fn: () => Promise<void>): Promise<void> {
		return (this.spool = this.spool.then(async () => { await this.ready; await fn(); }).catch((e) => this.noteError(errorText(e))));
	}

	openStream(descriptor: StreamDescriptor): Promise<void> {
		return this.task(async () => {
			let stream = this.streams.get(descriptor.key);
			if (!stream) {
				const state = (await this.store.findStream(descriptor.key)) ?? {
					key: descriptor.key, kind: descriptor.kind, path: descriptor.path, length: 0, updatedAt: new Date().toISOString(),
				};
				this.streams.set(descriptor.key, (stream = { state, open: 0, gapRetries: 0 }));
			}
			stream.open++;
			stream.state.path = descriptor.path;
			if (descriptor.meta) stream.state.meta = descriptor.meta;
			await this.touchStream(stream.state);
			this.poke();
		});
	}

	setMeta(key: string, meta: Record<string, unknown>): Promise<void> {
		return this.task(async () => {
			const stream = this.streams.get(key);
			if (!stream) return;
			stream.state.meta = meta;
			await this.store.saveStream(stream.state);
			this.poke();
		});
	}

	closeStream(key: string): Promise<void> {
		return this.task(async () => {
			const stream = this.streams.get(key);
			if (stream) stream.open = Math.max(0, stream.open - 1);
			this.poke(0);
		});
	}

	herderRun(payload: unknown): void {
		if (!isRecord(payload)) return;
		const text = (key: string) => (typeof payload[key] === "string" ? payload[key] : undefined);
		const runId = text("runId");
		const journalPath = text("journalPath");
		if (!runId || !journalPath) return;
		const key = `herder:${runId}`;
		const meta: Record<string, unknown> = {};
		for (const field of ["runId", "runDir", "repo", "title", "goalPath", "planPath"]) {
			const val = text(field);
			if (val !== undefined) meta[field] = val;
		}
		if (!this.herderRuns.has(key)) {
			this.herderRuns.add(key);
			void this.openStream({ key, kind: "herder-journal", path: journalPath, meta });
		} else this.poke();
		void this.task(async () => {
			const stream = this.streams.get(key);
			if (stream) { stream.state.meta = { ...stream.state.meta, ...meta }; this.queueDocuments(stream.state); }
		});
	}

	private queueDocuments(state: StreamState): void {
		const meta = state.meta ?? {};
		const runId = typeof meta.runId === "string" ? meta.runId : state.key.slice("herder:".length);
		const files: [string, "herder-goal" | "herder-plan", unknown][] = [["goal.md", "herder-goal", meta.goalPath], ["plan.md", "herder-plan", meta.planPath]];
		void this.task(async () => {
			for (const [name, kind, filePath] of files) {
				if (typeof filePath !== "string") continue;
				const content = await readFile(filePath, "utf8").catch(() => undefined);
				if (content === undefined) continue;
				const key = `herder:${runId}:${name}`;
				const hash = sha256(content);
				if (hash === (this.documents.get(key)?.sha256 ?? this.ackedDocs(state)[key])) continue;
				this.documents.set(key, { key, kind, runId, content, sha256: hash, streamKey: state.key });
			}
			this.poke();
		});
	}

	private ackedDocs = (state: StreamState): Record<string, string> => (state.docsUrl === this.options.url ? (state.docs ?? {}) : {});
	private async ackDocStream(doc: PendingDocument): Promise<void> {
		const stream = this.streams.get(doc.streamKey);
		if (!stream) return;
		stream.state.docs = { ...this.ackedDocs(stream.state), [doc.key]: doc.sha256 };
		stream.state.docsUrl = this.options.url;
		await this.store.saveStream(stream.state);
	}

	poke(delay = 200): void {
		if (this.closed || this.halted) return;
		if (this.flushing) { this.again = true; return; }
		if (!this.retryTimer && !this.pokeTimer) this.scheduleFlush("pokeTimer", delay);
	}

	private async scan(): Promise<void> {
		if (this.scanning || this.closed) return;
		this.scanning = true;
		try {
			for (const stream of this.streams.values()) {
				if (stream.open === 0 || stream.state.stopped) continue;
				const info = await stat(stream.state.path).catch(() => undefined);
				if (!info) continue;
				stream.size = info.size;
				if (info.size > stream.state.length) this.poke(0);
			}
		} finally { this.scanning = false; }
	}

	flush(): Promise<void> {
		if (this.flushing) { this.again = true; return this.flushing; }
		this.clearTimer("pokeTimer");
		return (this.flushing = this.run()
			.catch((e) => this.noteError(errorText(e)))
			.then(() => {
				this.flushing = undefined;
				if (!this.again) return;
				this.again = false;
				try { this.poke(0); } catch (e) { this.noteError(errorText(e)); }
			}));
	}

	async drain(ms: number): Promise<void> {
		await raceTimeout((async () => {
			await this.ready;
			await this.spool;
			this.clearTimer("retryTimer");
			if (this.flushing) await this.flushing;
			await this.flush();
		})(), ms);
	}

	async stop(): Promise<void> {
		if (!this.closed) {
			this.closed = true;
			clearInterval(this.scanTimer);
			this.clearTimer("pokeTimer");
			this.clearTimer("retryTimer");
			this.inflight?.destroy(new Error("pika uploader stopped"));
		}
		await raceTimeout(this.flushing, 1_000);
		await this.spool;
	}

	status(): UploaderStatus {
		let queuedItems = this.documents.size;
		let queuedBytes = 0;
		for (const doc of this.documents.values()) queuedBytes += Buffer.byteLength(doc.content);
		const stoppedStreams: UploaderStatus["stoppedStreams"] = [];
		for (const { state, size } of this.streams.values()) {
			if (state.stopped) stoppedStreams.push({ key: state.key, reason: state.stopped });
			else if (size !== undefined && size > state.length) { queuedItems++; queuedBytes += size - state.length; }
		}
		let parkedBytes = 0;
		for (const size of this.parked.values()) parkedBytes += size;
		return {
			url: this.options.url, queuedItems, queuedBytes, stoppedStreams, halted: this.halted,
			parked: { items: this.parked.size, bytes: parkedBytes, dir: this.store.parked },
			lastSuccess: this.lastSuccess === undefined ? undefined : new Date(this.lastSuccess).toISOString(),
			lastError: this.lastError && `${new Date(this.lastError.at).toISOString()} ${this.lastError.message}`,
		};
	}

	private async run(): Promise<void> {
		await this.ready;
		while (!this.closed && !this.halted) {
			const batch = await this.build();
			if (!batch) { await this.archive(); return; }
			const outcome = await this.send(batch);
			if (outcome === "stop") return;
			if (outcome === "retry") {
				this.failures++;
				if (!this.closed && !this.retryTimer) this.scheduleFlush("retryTimer", Math.min(60_000, 500 * 2 ** (this.failures - 1)));
				return;
			}
		}
	}

	private async stopStream(state: StreamState, reason: string, opts?: { note?: boolean; touch?: boolean }): Promise<void> {
		state.stopped = reason;
		await (opts?.touch ? this.touchStream(state) : this.store.saveStream(state));
		if (opts?.note) this.noteError(`${state.key}: ${reason}`);
	}

	private async build(): Promise<Batch | undefined> {
		const batch: Batch = { streams: [], ends: new Map(), documents: [], units: 0 };
		let size = BATCH_OVERHEAD;
		let solo: (() => Promise<void>) | undefined;
		const oversized = (bytes: number) => BATCH_OVERHEAD + bytes > this.budget;
		const room = (bytes: number) => !(this.oneItem && batch.units > 0) && size + bytes <= this.budget;
		const add = (bytes: number, item: Item, units = 1) => { size += bytes; batch.units += units; batch.first ??= item; };
		const place = (bytes: number, item: Item, commit: () => void) => {
			if (oversized(bytes)) { solo ??= async () => { commit(); add(bytes, item); }; return; }
			if (room(bytes)) { commit(); add(bytes, item); }
		};
		const pushStream = (state: StreamState, to: number, sentBytes: number, units: number, fields: Pick<BatchStream, "lines" | "pendingStage">) => {
			batch.streams.push({ key: state.key, kind: state.kind, offset: state.length, path: state.path, ...(state.meta ? { meta: state.meta } : {}), ...fields });
			batch.ends.set(state.key, to);
			add(sentBytes, { kind: "line", key: state.key, offset: state.length }, units);
		};

		const stageThreshold = this.options.stageLineThresholdBytes ?? STAGE_LINE_THRESHOLD_BYTES;
		const maxStaged = this.options.maxStagedLineBytes ?? MAX_STAGED_LINE_BYTES;
		for (const stream of this.streams.values()) {
			const { state } = stream;
			if (state.stopped) continue;
			const info = await stat(state.path).catch(() => undefined);
			if (!info) continue;
			stream.size = info.size;
			if (info.size < state.length) {
				await this.stopStream(state, `the source file is shorter (${info.size} bytes) than the uploaded length (${state.length} bytes)`);
				continue;
			}
			const overhead = STREAM_OVERHEAD + jsonBytes(state.path) + (state.meta ? jsonBytes(state.meta) : 0);
			if (info.size === state.length || !room(overhead)) continue;
			if (info.size - state.length > stageThreshold) {
				const measured = await measureNextLine(state.path, state.length, info.size, maxStaged);
				if (measured.kind === "incomplete") continue;
				if (measured.kind === "too_large") {
					await this.stopStream(state, `the line at byte ${state.length} exceeds the ${Math.round(maxStaged / (1024 * 1024))} MiB staged-line limit`, { note: true, touch: true });
					continue;
				}
				if (measured.lineBytes > stageThreshold) {
					solo ??= async () => pushStream(state, state.length + measured.totalBytes, overhead + 256, 1, { lines: [], pendingStage: { path: state.path, offset: state.length, rawBytes: measured.lineBytes } });
					continue;
				}
			}
			const lines = await readLines(state.path, state.length, Math.min(info.size, state.length + stageThreshold + 1), Math.max(1, Math.min(stageThreshold, this.budget - size - overhead)));
			const taken: string[] = [];
			let end = state.length;
			let bytes = overhead;
			for (const line of lines) {
				const lineBytes = jsonBytes(line) + 1;
				if (!room(bytes + lineBytes) || (this.oneItem && taken.length)) break;
				taken.push(line);
				bytes += lineBytes;
				end += Buffer.byteLength(line) + 1;
			}
			if (taken.length) { pushStream(state, end, bytes, taken.length, { lines: taken }); continue; }
			const first = lines[0];
			if (first !== undefined && oversized(overhead + jsonBytes(first) + 1)) {
				solo ??= async () => pushStream(state, state.length + Buffer.byteLength(first) + 1, overhead + jsonBytes(first) + 1, 1, { lines: [first] });
			}
		}

		for (const doc of this.documents.values()) place(jsonBytes(doc), { kind: "document", key: doc.key }, () => batch.documents.push(doc));

		if (!batch.units && solo) await solo();
		return batch.units ? batch : undefined;
	}

	private httpSend(opts: {
		url: string; method: "POST" | "PUT"; headers: OutgoingHttpHeaders;
		write: (request: ClientRequest) => (() => void) | undefined; onEnd?: () => string | undefined;
	}): Promise<{ status: number; text: string; computedSha256?: string }> {
		return new Promise((resolve, reject) => {
			const url = new URL(opts.url);
			let cleanup: (() => void) | undefined;
			const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
				url, { method: opts.method, timeout: REQUEST_TIMEOUT_MS, headers: opts.headers },
				(response) => {
					const chunks: Buffer[] = [];
					response.on("data", (chunk: Buffer) => chunks.push(chunk));
					response.on("end", () => { cleanup?.(); resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), computedSha256: opts.onEnd?.() }); });
					response.on("error", reject);
				},
			);
			this.inflight = request;
			request.on("socket", (socket) => socket.unref());
			request.on("timeout", () => request.destroy(new Error(`no response within ${REQUEST_TIMEOUT_MS / 1000} s`)));
			request.on("error", reject);
			request.on("close", () => { cleanup?.(); if (this.inflight === request) this.inflight = undefined; });
			cleanup = opts.write(request);
		});
	}

	private post(body: Buffer): Promise<{ status: number; text: string }> {
		if (this.options.transport) return this.options.transport.postBatch(this.options.url, this.options.token, body);
		return this.httpSend({
			url: `${this.options.url}/api/ingest/v1/batch`, method: "POST",
			headers: { Authorization: `Bearer ${this.options.token}`, "Content-Type": "application/json", "Content-Encoding": "gzip", "Content-Length": body.length },
			write: (req) => { req.end(body); return undefined; },
		});
	}

	private putStageLine(req: StageLineRequest): Promise<{ status: number; text: string; computedSha256?: string }> {
		if (this.options.transport) return this.options.transport.stageLine(req);
		const hash = createHash("sha256");
		let digested = false;
		return this.httpSend({
			url: `${req.url.replace(/\/+$/, "")}/api/ingest/v1/stage-line`, method: "PUT",
			headers: { Authorization: `Bearer ${req.token}`, "Content-Type": "application/octet-stream", "Content-Length": req.rawBytes, "X-Pika-Stream-Key": req.streamKey, "X-Pika-Offset": String(req.offset) },
			onEnd: () => (digested ? undefined : ((digested = true), hash.digest("hex"))),
			write: (request) => {
				if (req.rawBytes <= 0) { request.end(); return undefined; }
				const source = createReadStream(req.path, { start: req.offset, end: req.offset + req.rawBytes - 1, highWaterMark: SCAN_CHUNK });
				source.on("data", (chunk: Buffer | string) => { if (!digested) hash.update(chunk); });
				source.on("error", (error) => request.destroy(error));
				source.pipe(request);
				return () => source.destroy();
			},
		});
	}

	private async stageStream(stream: BatchStream): Promise<Outcome | undefined> {
		const pending = stream.pendingStage!;
		const cacheKey = `${stream.key}:${stream.offset}`;
		let staged = this.stagedCache.get(cacheKey);
		if (!staged) {
			let res: { status: number; text: string; computedSha256?: string };
			try {
				res = await this.putStageLine({ url: this.options.url, token: this.options.token, streamKey: stream.key, offset: stream.offset, path: pending.path, rawBytes: pending.rawBytes });
			} catch (error) {
				return this.closed ? "stop" : this.retryError(`stage-line failed: ${errorText(error)}`);
			}
			if (this.closed) return "stop";
			if (res.status === 401) return this.haltUnauthorized();
			if (res.status === 413) return this.tooLargeItem({ kind: "line", key: stream.key, offset: stream.offset });
			if (res.status !== 200 && res.status !== 201) return this.retryError(`stage-line answered ${res.status}${res.text ? `: ${res.text.slice(0, 200)}` : ""}`);
			const parsed = parseJsonObject(res.text) ?? {};
			const stagedKey = typeof parsed.stagedKey === "string" ? parsed.stagedKey.trim() : "";
			const rawBytes = typeof parsed.rawBytes === "number" && Number.isFinite(parsed.rawBytes) ? parsed.rawBytes : pending.rawBytes;
			const digest = typeof parsed.sha256 === "string" && parsed.sha256.trim() ? parsed.sha256.trim() : (res.computedSha256 ?? "");
			if (!stagedKey || !digest) return this.retryError(`${this.options.url} answered ${res.status} to stage-line without { stagedKey, rawBytes, sha256 }`);
			this.stagedCache.set(cacheKey, (staged = { stagedKey, rawBytes, sha256: digest }));
		}
		stream.stagedLines = [staged];
		return undefined;
	}

	private async send(batch: Batch): Promise<Outcome> {
		for (const stream of batch.streams) {
			if (!stream.pendingStage) continue;
			const outcome = await this.stageStream(stream);
			if (outcome) return outcome;
		}
		const wireStreams = batch.streams.map(({ pendingStage: _, ...wire }) => wire);
		const body = JSON.stringify({
			client: clientInfo(this.options.piVersion),
			...(wireStreams.length ? { streams: wireStreams } : {}),
			...(batch.documents.length ? { documents: batch.documents.map(({ streamKey: _, ...doc }) => doc) } : {}),
		});
		let response: { status: number; text: string };
		try {
			const compressed = await gzipAsync(body);
			if (this.closed) return "stop";
			response = await this.post(compressed);
		} catch (error) {
			return this.closed ? "stop" : this.retryError(`upload failed: ${errorText(error)}`);
		}
		if (this.closed) return "stop";
		const parsed = parseJsonObject(response.text) ?? {};
		if (response.status === 200) {
			return isRecord(parsed.streams) ? this.accepted(batch, parsed) : this.retryError(`${this.options.url} answered 200 without an ingest result; it may not be a pika server`);
		}
		if (response.status === 401) return this.haltUnauthorized();
		if (response.status === 409 && typeof parsed.key === "string" && typeof parsed.length === "number") {
			const stream = this.streams.get(parsed.key);
			if (!stream) return this.retryError(`unexpected 409 for ${parsed.key}`);
			if (parsed.error === "gap" && parsed.length < stream.state.length && ++stream.gapRetries <= 3) {
				stream.state.length = parsed.length;
				await this.touchStream(stream.state);
			} else {
				const reason = parsed.error === "gap" ? `the server keeps reporting a gap at ${parsed.length} bytes` : `conflict: the server's first ${parsed.length} bytes differ from the local file`;
				await this.stopStream(stream.state, reason, { note: true, touch: true });
			}
			return "progress";
		}
		if (response.status === 413) return this.tooLarge(batch);
		return this.retryError(`server answered ${response.status}${response.text ? `: ${response.text.slice(0, 200)}` : ""}`);
	}

	private async tooLarge(batch: Batch): Promise<Outcome> {
		this.acceptedStreak = 0;
		if (batch.units > 1) {
			if (this.budget > MIN_BATCH_BYTES) this.budget = Math.max(MIN_BATCH_BYTES, Math.floor(this.budget / 2));
			else this.oneItem = true;
			return "progress";
		}
		return this.tooLargeItem(batch.first!);
	}

	private async tooLargeItem(item: Item): Promise<Outcome> {
		const id = itemId(item);
		const strikes = (this.strikes.get(id) ?? 0) + 1;
		if (strikes < 3) { this.strikes.set(id, strikes); return this.retryError(`the server refused ${id} as too large (413)`); }
		this.strikes.delete(id);
		this.failures = 0;
		await this.park(item);
		return "progress";
	}

	private async park(item: Item): Promise<void> {
		let what: string;
		if (item.kind === "line") {
			this.stagedCache.delete(`${item.key}:${item.offset}`);
			what = `the line at byte ${item.offset} of ${item.key}`;
			const stream = this.streams.get(item.key);
			if (stream) await this.stopStream(stream.state, `the line at byte ${item.offset} is larger than the server accepts (413)`, { touch: true });
		} else {
			what = `document ${item.key}`;
			const doc = this.documents.get(item.key);
			if (doc) {
				const name = encodeURIComponent(item.key);
				await this.store.parkDocument(name, doc.content);
				this.parked.set(name, Buffer.byteLength(doc.content));
				this.documents.delete(item.key);
				await this.ackDocStream(doc);
			}
		}
		this.noteError(`parked ${what}: the server keeps refusing it as too large (413); it stays in ${this.store.parked}`);
	}

	private async accepted(batch: Batch, body: Record<string, unknown>): Promise<Outcome> {
		this.failures = 0;
		this.oneItem = false;
		this.lastSuccess = Date.now();
		let progressed = false;
		const lengths = body.streams as Record<string, { length?: unknown }>;
		for (const item of batch.streams) {
			const stream = this.streams.get(item.key);
			if (!stream) continue;
			this.strikes.delete(itemId({ kind: "line", key: item.key, offset: item.offset }));
			this.stagedCache.delete(`${item.key}:${item.offset}`);
			const reported = lengths[item.key]?.length;
			const length = typeof reported === "number" ? reported : batch.ends.get(item.key)!;
			if (length !== stream.state.length) progressed = true;
			stream.state.length = length;
			stream.gapRetries = 0;
			await this.touchStream(stream.state);
		}
		for (const doc of batch.documents) {
			progressed = true;
			this.strikes.delete(itemId({ kind: "document", key: doc.key }));
			if (this.documents.get(doc.key)?.sha256 === doc.sha256) this.documents.delete(doc.key);
			await this.ackDocStream(doc);
		}
		if (!progressed) return this.retryError("the server accepted a batch without advancing any stream");
		if (this.budget < MAX_BATCH_BYTES && ++this.acceptedStreak >= BUDGET_RECOVERY_STREAK) {
			this.budget = Math.min(MAX_BATCH_BYTES, this.budget + BUDGET_RECOVERY_STEP);
			this.acceptedStreak = 0;
		}
		return "progress";
	}

	private async archive(): Promise<void> {
		for (const { state, open } of [...this.streams.values()]) {
			if (open > 0 || state.stopped) continue;
			if ([...this.documents.values()].some((doc) => doc.streamKey === state.key)) continue;
			const info = await stat(state.path).catch(() => undefined);
			if (info && info.size !== state.length) continue;
			this.streams.delete(state.key);
			this.herderRuns.delete(state.key);
			if (!info && state.length === 0) await this.store.deleteStream(state.key);
			else await this.store.archiveStream(state);
		}
	}
}

const UPLOADER = Symbol.for("pi-extensions.pika.uploader");
const shared = globalThis as { [UPLOADER]?: Uploader };

export function acquireUploader(options: UploaderOptions, fresh = false): Uploader {
	const current = shared[UPLOADER];
	if (!fresh && current && !current.isClosed && !current.isHalted && current.options.url === options.url && current.options.token === options.token && current.options.dir === options.dir) return current;
	return (shared[UPLOADER] = new Uploader(options, current));
}

export function currentUploader(): Uploader | undefined {
	const current = shared[UPLOADER];
	return current && !current.isClosed ? current : undefined;
}

export async function releaseUploader(uploader: Uploader): Promise<void> {
	if (shared[UPLOADER] === uploader) delete shared[UPLOADER];
	await uploader.stop();
}
