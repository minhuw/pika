import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { type ClientRequest, request as httpRequest, type OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { sha256, splitPayload } from "./blocks.ts";
import { MAX_ACKED, type RequestRecord, type ServerInfo, type SpooledRequest, Store, type StreamKind, type StreamState } from "./store.ts";
import { errorText, isErrno, isRecord, omitUndefined, parseJsonObject, raceTimeout, unrefTimer } from "./util.ts";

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
const BLOB_OVERHEAD = 90;
const REQUEST_TIMEOUT_MS = 30_000;
const HELD_CHECK_MS = 5_000;
const COMPARABLE_START = /^(?:\d+|[0-9a-f-]*:\d+)$/;
const HASH = /^[0-9a-f]{64}$/;
const HALTED_401 = "the server rejected the token (401); uploads stopped until /pika login succeeds or a new session starts";

const gzipAsync = promisify(gzip);
const execFileAsync = promisify(execFile);

export interface StagedLineRef { stagedKey: string; rawBytes: number; sha256: string }
export interface StageLineRequest { url: string; token: string; streamKey: string; offset: number; path: string; rawBytes: number }
export interface UploaderTransport {
	postBatch(url: string, token: string, body: Buffer): Promise<{ status: number; text: string }>;
	stageLine(request: StageLineRequest): Promise<{ status: number; text: string }>;
	fetchHealth?(url: string, signal: AbortSignal): Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>;
}
export interface UploaderOptions {
	url: string; token: string; dir: string; piVersion?: string; owner?: OwnerProcess;
	stageLineThresholdBytes?: number; maxStagedLineBytes?: number; transport?: UploaderTransport;
}
export interface OwnerProcess { pid: number; machine?: string; host?: string; started?: string }
export interface UploaderStatus {
	url: string; queuedItems: number; queuedBytes: number; parked: { items: number; bytes: number; dir: string };
	lastSuccess?: string; lastError?: string; halted?: string; stoppedStreams: { key: string; reason: string }[];
}
export interface StreamDescriptor { key: string; kind: StreamKind; path: string; meta?: Record<string, unknown> }
export type RequestInput = Omit<RequestRecord, "skeleton" | "blocks">;
export type RequestCompletion = Pick<RequestRecord, "assistant" | "timing" | "provider" | "api" | "model">;
export type PayloadSource = { json: string } | { value: unknown };
export type MeasuredLine = { kind: "incomplete" } | { kind: "line"; lineBytes: number; totalBytes: number } | { kind: "too_large"; seenBytes: number };
export interface MachineSource { id: string; fromOs: boolean }

type Stream = { state: StreamState; open: number; size?: number; gapRetries: number };
type PendingDocument = { key: string; kind: "herder-goal" | "herder-plan"; runId: string; content: string; sha256: string; streamKey: string };
type PendingRequest = { record: SpooledRequest; bytes: number; missingRounds: number };
type SpooledBlob = { size: number; refs: number; text?: string };
type Item = { kind: "line"; key: string; offset: number } | { kind: "blob"; hash: string } | { kind: "request"; id: string } | { kind: "document"; key: string };
type BatchStream = StreamDescriptor & { offset: number; lines: string[]; stagedLines?: StagedLineRef[]; pendingStage?: { path: string; offset: number; rawBytes: number } };
type Batch = { streams: BatchStream[]; ends: Map<string, number>; documents: PendingDocument[]; blobs: { hash: string; data: string }[]; requests: SpooledRequest[]; units: number; first?: Item };
type Outcome = "progress" | "retry" | "stop";
type Holder = "alive" | "dead" | "unverified";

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
const wireRecord = ({ awaiting: _, ...record }: SpooledRequest): RequestRecord => record;
const itemId = (item: Item) =>
	item.kind === "line" ? `line:${item.key}:${item.offset}` : `${item.kind}:${"hash" in item ? item.hash : "id" in item ? item.id : item.key}`;
const countItems = (items: readonly string[]): Map<string, number> => {
	const counts = new Map<string, number>();
	for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
	return counts;
};

function alive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; } catch (error) { return isErrno(error, "EPERM"); }
}

let bootId: Promise<string> | undefined;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LSTART = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/;

export async function processStart(pid: number): Promise<string | undefined> {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		if (process.platform === "linux") {
			const stat = await readFile(`/proc/${pid}/stat`, "utf8");
			const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
			bootId ??= readFile("/proc/sys/kernel/random/boot_id", "utf8").then((t) => t.trim(), () => "");
			return ticks ? `${await bootId}:${ticks}` : undefined;
		}
		if (process.platform === "win32") return undefined;
		const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, TZ: "UTC0", LC_ALL: "C" }, timeout: 5_000 });
		const m = LSTART.exec(stdout.trim());
		const month = m ? MONTHS.indexOf(m[1]!) : -1;
		return m && month >= 0 ? String(Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])) / 1000) : undefined;
	} catch { return undefined; }
}

let machine: Promise<MachineSource> | undefined;

export function machineSource(): Promise<MachineSource> {
	return (machine ??= (async () => {
		try {
			if (process.platform === "linux") {
				for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
					const id = (await readFile(file, "utf8").catch(() => "")).trim();
					if (id) return { id, fromOs: true };
				}
			} else if (process.platform === "darwin") {
				const { stdout } = await execFileAsync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { timeout: 5_000 });
				const id = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout)?.[1];
				if (id) return { id, fromOs: true };
			}
		} catch { /* fall back to hostname */ }
		return { id: hostname(), fromOs: false };
	})());
}

export const machineId = (): Promise<string> => machineSource().then((s) => s.id);

let thisProcess: Promise<OwnerProcess> | undefined;
const currentProcess = () =>
	(thisProcess ??= Promise.all([processStart(process.pid), machineId()]).then(([started, id]) => omitUndefined<OwnerProcess>({ pid: process.pid, machine: id, started })));

const OWNERS = Symbol.for("pi-extensions.pika.owners");
const localOwners = (): Set<string> => ((globalThis as { [OWNERS]?: Set<string> })[OWNERS] ??= new Set());

/** Process-wide uploader: streams session/herder files by cursor and spools requests + blocks to disk. */
export class Uploader {
	readonly store: Store;
	readonly ready: Promise<void>;
	readonly id = randomUUID();
	private readonly streams = new Map<string, Stream>();
	private readonly requests = new Map<string, PendingRequest>();
	private readonly blobs = new Map<string, SpooledBlob>();
	private readonly acked = new Set<string>();
	private ackedAppends = 0;
	private readonly parked = new Map<string, number>();
	private readonly strikes = new Map<string, number>();
	private readonly stagedCache = new Map<string, StagedLineRef>();
	private readonly documents = new Map<string, PendingDocument>();
	private readonly herderRuns = new Set<string>();
	private ackedUrl?: string;
	private self: OwnerProcess = { pid: process.pid };
	private readonly owners = new Map<string, { verdict: Holder; at: number }>();
	private heldElsewhere = false;
	private heldCheckedAt = 0;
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
	private serverFeatures?: Set<string>;
	private healthChecked = false;
	private healthAbort?: AbortController;
	private healthPromise?: Promise<void>;

	constructor(readonly options: UploaderOptions, previous?: Uploader) {
		this.store = new Store(options.dir);
		this.hydrateFeatures(this.store.loadServerInfoSync(), previous);
		if (!options.owner) localOwners().add(this.id);
		this.ready = this.load(previous).catch((error) => this.noteError(`loading local state: ${errorText(error)}`));
		this.scanTimer = unrefTimer(setInterval(() => { this.scan().catch((e) => this.noteError(errorText(e))); }, 1_000));
	}

	get isClosed(): boolean { return this.closed; }
	get isHalted(): boolean { return this.halted !== undefined; }
	get inlineTiming(): boolean { return this.serverFeatures?.has("inline_timing_v1") ?? false; }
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
	private hydrateFeatures(cached: ServerInfo | undefined, previous?: Uploader): void {
		if (cached?.url === this.options.url) this.serverFeatures = new Set(cached.features);
		else if (previous?.options.url === this.options.url && previous.serverFeatures) this.serverFeatures = new Set(previous.serverFeatures);
	}

	private async load(previous?: Uploader): Promise<void> {
		if (previous) { await previous.stop(); await previous.ready; }
		this.self = this.options.owner ?? (await currentProcess());
		await this.store.init();
		this.hydrateFeatures(await this.store.loadServerInfo(), previous);
		const acked = await this.store.loadAcked();
		this.ackedUrl = acked.url;
		if (acked.url === this.options.url) for (const hash of acked.hashes) this.acked.add(hash);
		else if (!this.closed) await this.store.rewriteAcked(this.options.url, []);
		for (const state of await this.store.loadActiveStreams()) {
			if (this.streams.has(state.key)) continue;
			if (this.adoptDocsUrl(state) && !this.closed) await this.store.saveStream(state);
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
		// Load requests before listing blobs so any newly written block whose request is unseen has mtime >= cutoff.
		const cutoff = Date.now() - 60_000;
		const refs = new Map<string, number>();
		for (const record of await this.store.loadRequests()) {
			this.requests.set(record.id, { record, bytes: jsonBytes(record), missingRounds: 0 });
			for (const hash of record.blocks) refs.set(hash, (refs.get(hash) ?? 0) + 1);
		}
		for (const { hash, size, mtimeMs } of await this.store.listBlobs()) {
			const count = refs.get(hash);
			if (count) this.blobs.set(hash, { size, refs: count });
			else if (mtimeMs < cutoff && !this.closed) await this.store.deleteBlob(hash);
		}
		for (const [hash, blob] of previous?.blobs ?? []) {
			const count = !this.blobs.has(hash) && blob.text !== undefined ? refs.get(hash) : undefined;
			if (!count) continue;
			if (!this.acked.has(hash) && !this.closed) {
				await this.store.saveBlob(hash, blob.text!);
				this.blobs.set(hash, { size: blob.size, refs: count });
			} else this.blobs.set(hash, { size: blob.size, refs: count, text: blob.text });
		}
		this.poke(0);
		if (!this.closed) void this.refreshHealth();
	}

	private async setServerFeatures(next: string[]): Promise<void> {
		this.healthChecked = true;
		const changed = !this.serverFeatures || this.serverFeatures.size !== next.length || next.some((f) => !this.serverFeatures!.has(f));
		if (changed && !this.closed) await this.store.saveServerInfo({ url: this.options.url, features: next });
		if (!this.closed) this.serverFeatures = new Set(next);
	}

	refreshHealth(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (this.healthPromise) return this.healthPromise;
		const controller = new AbortController();
		this.healthAbort = controller;
		let run!: Promise<void>;
		run = (async () => {
			try {
				const url = `${this.options.url.replace(/\/+$/, "")}/api/health`;
				const signal = AbortSignal.any([AbortSignal.timeout(5_000), controller.signal]);
				const response = this.options.transport?.fetchHealth
					? await this.options.transport.fetchHealth(url, signal)
					: await fetch(url, { signal, redirect: "error" });
				if (this.closed) return;
				if (response.status === 404) { await this.setServerFeatures([]); return; }
				if (!response.ok) return;
				const body = (await response.json()) as { features?: unknown };
				if (isRecord(body)) await this.setServerFeatures(Array.isArray(body.features) ? body.features.filter((f): f is string => typeof f === "string") : []);
			} catch { /* best-effort capability discovery */ } finally {
				if (this.healthAbort === controller) this.healthAbort = undefined;
				if (this.healthPromise === run) this.healthPromise = undefined;
			}
		})();
		return (this.healthPromise = run);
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
				this.adoptDocsUrl(state);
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

	private async persistBlob(hash: string, text: string, target?: SpooledBlob): Promise<void> {
		await this.store.saveBlob(hash, text);
		const current = this.blobs.get(hash);
		if (current && (!target || current === target)) current.text = undefined;
		else if (!current) await this.store.deleteBlob(hash);
	}

	private async deleteUnusedBlobs(hashes: readonly string[]): Promise<void> {
		for (const hash of hashes) {
			const current = this.blobs.get(hash);
			if (!current || current.text !== undefined) await this.store.deleteBlob(hash);
		}
	}

	enqueueRequest(input: RequestInput, payload: PayloadSource, options: { awaiting?: boolean } = {}): Promise<void> {
		return this.task(async () => {
			const value: unknown = "json" in payload ? JSON.parse(payload.json) : JSON.parse(JSON.stringify(payload.value) ?? "null");
			const split = splitPayload(value);
			const record: SpooledRequest = {
				...input, skeleton: split.skeleton, blocks: split.blocks,
				...(options.awaiting ? { awaiting: { ...this.self, owner: this.id } } : {}),
			};
			for (const [hash, text] of split.data) {
				if (this.parked.has(hash)) continue;
				const blob = this.blobs.get(hash);
				if (blob) {
					blob.refs++;
					if (blob.text !== undefined && !this.acked.has(hash)) await this.persistBlob(hash, text, blob);
					continue;
				}
				if (this.acked.has(hash)) {
					this.blobs.set(hash, { size: Buffer.byteLength(text), refs: this.blockRefs(hash) + 1, text });
					continue;
				}
				await this.store.saveBlob(hash, text);
				const existing = this.blobs.get(hash);
				if (existing) { existing.refs++; existing.text = undefined; }
				else this.blobs.set(hash, { size: Buffer.byteLength(text), refs: this.blockRefs(hash) + 1 });
			}
			const bytes = await this.store.saveRequest(record);
			const current = this.requests.get(record.id);
			if (current) await this.deleteUnusedBlobs(this.forget(current.record));
			this.requests.set(record.id, { record, bytes, missingRounds: 0 });
			this.poke();
		});
	}

	completeRequest(id: string, completion: RequestCompletion = {}): Promise<void> {
		return this.task(async () => {
			const held = await this.store.loadRequest(id);
			if (!held?.awaiting || !this.holds(held.awaiting)) return;
			const { awaiting: _, ...record } = held;
			for (const [key, value] of Object.entries(completion)) if (value !== undefined) (record as Record<string, unknown>)[key] = value;
			const bytes = await this.store.saveRequest(record);
			const pending = this.requests.get(id);
			if (pending) { pending.record = record; pending.bytes = bytes; }
			this.poke();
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

	private adoptDocsUrl(state: StreamState): boolean {
		if (!state.docs || state.docsUrl !== undefined || this.ackedUrl === undefined) return false;
		state.docsUrl = this.ackedUrl;
		return true;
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
			if (this.heldElsewhere && Date.now() - this.heldCheckedAt >= HELD_CHECK_MS) this.poke(0);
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
			this.healthAbort?.abort();
			this.inflight?.destroy(new Error("pika uploader stopped"));
		}
		await raceTimeout(Promise.all([this.flushing, this.healthPromise]), 1_000);
		await this.spool;
	}

	status(): UploaderStatus {
		let queuedItems = this.requests.size + this.documents.size;
		let queuedBytes = 0;
		for (const { bytes } of this.requests.values()) queuedBytes += bytes;
		for (const [hash, { size }] of this.blobs) if (!this.acked.has(hash)) { queuedItems++; queuedBytes += size; }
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

	private holds(awaiting: NonNullable<SpooledRequest["awaiting"]>): boolean {
		return awaiting.owner === this.id || (!this.options.owner && awaiting.pid === process.pid && localOwners().has(awaiting.owner));
	}

	private async holderAlive(record: SpooledRequest): Promise<boolean> {
		const awaiting = record.awaiting!;
		const known = this.owners.get(awaiting.owner);
		let verdict = known && Date.now() - known.at < HELD_CHECK_MS ? known.verdict : undefined;
		if (!verdict) {
			verdict = await this.checkHolder(awaiting);
			this.owners.set(awaiting.owner, { verdict, at: Date.now() });
		}
		return verdict === "unverified" ? Date.now() - Date.parse(record.at) < 6 * 60 * 60 * 1000 : verdict === "alive";
	}

	private async checkHolder(awaiting: NonNullable<SpooledRequest["awaiting"]>): Promise<Holder> {
		const comparable = awaiting.started !== undefined && COMPARABLE_START.test(awaiting.started);
		const sameStart = async () => comparable && alive(awaiting.pid) && (await processStart(awaiting.pid)) === awaiting.started;
		const local = awaiting.machine !== undefined ? awaiting.machine === this.self.machine : awaiting.host === undefined || awaiting.host === hostname() || (await sameStart());
		if (!local) return "unverified";
		if (!alive(awaiting.pid)) return "dead";
		if (awaiting.pid === process.pid) return localOwners().has(awaiting.owner) ? "alive" : "dead";
		if (comparable) {
			const started = await processStart(awaiting.pid);
			if (started !== undefined) return started === awaiting.started ? "alive" : "dead";
		}
		return "unverified";
	}

	private async sendable(pending: PendingRequest): Promise<boolean> {
		if (pending.record.awaiting && this.holds(pending.record.awaiting)) return false;
		if (!(await this.reload(pending))) return false;
		const { record } = pending;
		if (!record.awaiting) return true;
		if (this.holds(record.awaiting)) return false;
		if (!(await this.holderAlive(record))) return true;
		this.heldElsewhere = true;
		return false;
	}

	private blockRefs(hash: string): number {
		let count = 0;
		for (const { record } of this.requests.values()) for (const block of record.blocks) if (block === hash) count++;
		return count;
	}

	private async blobSize(hash: string): Promise<number | undefined> {
		if (!HASH.test(hash)) return undefined;
		const info = await stat(join(this.store.blobs, hash)).catch(() => undefined);
		return info?.isFile() ? info.size : undefined;
	}

	private trackDiskBlob(hash: string, size: number | undefined): void {
		if (size === undefined || this.blobs.has(hash) || this.parked.has(hash)) return;
		const refs = this.blockRefs(hash);
		if (refs > 0) this.blobs.set(hash, { size, refs });
	}

	private reconcileBlobs(previousBlocks: readonly string[], nextBlocks: readonly string[], found: ReadonlyMap<string, number>): void {
		const oldCounts = countItems(previousBlocks);
		const newCounts = countItems(nextBlocks);
		for (const [hash, oldCount] of oldCounts) {
			const diff = (newCounts.get(hash) ?? 0) - oldCount;
			const blob = diff < 0 ? this.blobs.get(hash) : undefined;
			if (!blob) continue;
			if ((blob.refs += diff) <= 0) this.blobs.delete(hash);
		}
		for (const [hash, newCount] of newCounts) {
			if (this.parked.has(hash)) continue;
			const blob = this.blobs.get(hash);
			if (blob) { const diff = newCount - (oldCounts.get(hash) ?? 0); if (diff > 0) blob.refs += diff; }
			else this.trackDiskBlob(hash, found.get(hash));
		}
	}

	private async reload(pending: PendingRequest): Promise<boolean> {
		const id = pending.record.id;
		const record = await this.store.loadRequest(id);
		if (this.requests.get(id) !== pending) return false;
		if (!record) { this.forget(pending.record); return false; }
		const found = new Map<string, number>();
		for (const hash of new Set(record.blocks.filter((h) => !this.blobs.has(h) && !this.parked.has(h)))) {
			const size = await this.blobSize(hash);
			if (size !== undefined) found.set(hash, size);
		}
		if (this.requests.get(id) !== pending) return false;
		const previous = pending.record;
		pending.record = record;
		pending.bytes = jsonBytes(record);
		this.reconcileBlobs(previous.blocks, record.blocks, found);
		return true;
	}

	private async stopStream(state: StreamState, reason: string, opts?: { note?: boolean; touch?: boolean }): Promise<void> {
		state.stopped = reason;
		await (opts?.touch ? this.touchStream(state) : this.store.saveStream(state));
		if (opts?.note) this.noteError(`${state.key}: ${reason}`);
	}

	private async build(): Promise<Batch | undefined> {
		const batch: Batch = { streams: [], ends: new Map(), documents: [], blobs: [], requests: [], units: 0 };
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

		const inBatch = new Set<string>();
		const needed = (hash: string) => !this.acked.has(hash) && !inBatch.has(hash) && !this.parked.has(hash) && this.blobs.has(hash);
		const readBlob = async (hash: string): Promise<string | undefined> => {
			const blob = this.blobs.get(hash);
			return blob ? (blob.text ?? (await this.store.readBlob(hash))) : undefined;
		};
		const soloBlob = (hash: string) => async () => {
			const data = await readBlob(hash);
			if (data === undefined) { this.blobs.delete(hash); return; }
			batch.blobs.push({ hash, data });
			add(jsonBytes(data) + BLOB_OVERHEAD, { kind: "blob", hash });
		};
		const fitBlob = (bytes: number, hash: string): boolean => {
			if (oversized(bytes)) { solo ??= soloBlob(hash); return false; }
			return room(bytes);
		};
		this.heldElsewhere = false;
		this.heldCheckedAt = Date.now();
		for (const pending of [...this.requests.values()]) {
			if (!oversized(pending.bytes) && !room(pending.bytes)) continue;
			if (!(await this.sendable(pending))) continue;
			const { record } = pending;
			for (const hash of record.blocks) {
				if (!needed(hash) || !fitBlob(this.blobs.get(hash)!.size + BLOB_OVERHEAD, hash)) continue;
				const data = await readBlob(hash);
				if (data === undefined) { this.blobs.delete(hash); continue; }
				const bytes = jsonBytes(data) + BLOB_OVERHEAD;
				if (!fitBlob(bytes, hash)) continue;
				batch.blobs.push({ hash, data });
				inBatch.add(hash);
				add(bytes, { kind: "blob", hash });
			}
			if (record.blocks.some(needed)) continue;
			place(jsonBytes(wireRecord(record)) + 2, { kind: "request", id: record.id }, () => batch.requests.push(record));
		}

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
			...(batch.blobs.length ? { blobs: batch.blobs } : {}),
			...(batch.requests.length ? { requests: batch.requests.map(wireRecord) } : {}),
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
		} else if (item.kind === "blob") {
			what = `block ${item.hash}`;
			const blob = this.blobs.get(item.hash);
			if (blob?.text !== undefined) await this.store.saveBlob(item.hash, blob.text);
			await this.store.parkBlob(item.hash);
			this.parked.set(item.hash, blob?.size ?? 0);
			this.blobs.delete(item.hash);
		} else if (item.kind === "request") {
			what = `request ${item.id}`;
			const pending = this.requests.get(item.id);
			await this.store.parkRequest(item.id);
			this.parked.set(`${item.id}.json`, pending?.bytes ?? 0);
			if (pending) await this.finish(pending.record, false);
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

	private forget(record: SpooledRequest): string[] {
		this.requests.delete(record.id);
		this.strikes.delete(itemId({ kind: "request", id: record.id }));
		const unused: string[] = [];
		for (const hash of record.blocks) {
			const blob = this.blobs.get(hash);
			if (!blob || --blob.refs > 0) continue;
			this.blobs.delete(hash);
			if (blob.text === undefined) unused.push(hash);
		}
		return unused;
	}

	private async finish(record: SpooledRequest, deleteRecord = true): Promise<void> {
		const unused = this.forget(record);
		if (deleteRecord) await this.store.deleteRequest(record.id);
		await this.deleteUnusedBlobs(unused);
	}

	private async accepted(batch: Batch, body: Record<string, unknown>): Promise<Outcome> {
		this.failures = 0;
		this.oneItem = false;
		this.lastSuccess = Date.now();
		if (!this.healthChecked && !this.closed) void this.refreshHealth();
		let progressed = batch.requests.length + batch.blobs.length > 0;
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
		const missing = new Set(Array.isArray(body.missingBlobs) ? body.missingBlobs.filter((h): h is string => typeof h === "string") : []);
		const newlyAcked: string[] = [];
		for (const { hash } of batch.blobs) {
			this.strikes.delete(itemId({ kind: "blob", hash }));
			if (missing.has(hash)) continue;
			this.acked.delete(hash);
			this.acked.add(hash);
			newlyAcked.push(hash);
		}
		for (const hash of missing) this.acked.delete(hash);
		let unavailable = 0;
		const toPersist = new Set<string>();
		for (const record of batch.requests) {
			const pending = this.requests.get(record.id);
			if (!pending || pending.record !== record) continue;
			const lacking = record.blocks.filter((h) => missing.has(h) && !this.parked.has(h));
			for (const hash of lacking) if (!this.blobs.has(hash)) this.trackDiskBlob(hash, await this.blobSize(hash));
			if (this.requests.get(record.id) !== pending || pending.record !== record) continue;
			const resend = lacking.filter((h) => this.blobs.has(h));
			if (resend.length && ++pending.missingRounds <= 3) {
				for (const hash of resend) toPersist.add(hash);
				continue;
			}
			unavailable += lacking.length;
			await this.finish(record);
		}
		for (const hash of missing) if (this.blobs.get(hash)?.text !== undefined) toPersist.add(hash);
		for (const hash of toPersist) {
			const blob = this.blobs.get(hash);
			if (blob?.text !== undefined) await this.persistBlob(hash, blob.text);
		}
		if (unavailable) this.noteError(`the server is missing ${unavailable} block(s) that cannot be sent; affected requests stay incomplete`);
		for (const hash of this.acked) {
			if (this.acked.size <= MAX_ACKED) break;
			this.acked.delete(hash);
		}
		this.ackedAppends += newlyAcked.length;
		if (this.ackedAppends > MAX_ACKED) { this.ackedAppends = 0; await this.store.rewriteAcked(this.options.url, [...this.acked]); }
		else await this.store.appendAcked(newlyAcked);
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
