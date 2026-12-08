import { readFileSync } from "node:fs";
import { appendFile, chmod, mkdir, readdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { isErrno, isRecord } from "./util.ts";

export type StreamKind = "session" | "herder-journal";

export interface StreamState {
	key: string; kind: StreamKind; path: string; length: number;
	meta?: Record<string, unknown>; stopped?: string; docs?: Record<string, string>; docsUrl?: string; updatedAt: string;
}
export interface RequestTiming { sentAt?: number; responseAt?: number; firstTokenAt?: number; firstToken?: "text" | "thinking" | "toolCall" }
export interface RequestRecord {
	id: string; sessionId: string; seq: number; at: string; fidelity: "payload" | "context";
	provider?: string; api?: string; model?: string; assistant?: { timestamp: number; responseId?: string };
	timing?: RequestTiming; skeleton: unknown; blocks: string[];
}
export interface SpooledRequest extends RequestRecord {
	awaiting?: { pid: number; owner: string; machine?: string; host?: string; started?: string };
}
export interface ServerInfo { url: string; features: string[] }

export const MAX_ACKED = 100_000;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const HASH = /^[0-9a-f]{64}$/;
const REQUEST_ID = /^[A-Za-z0-9-]{1,100}$/;
const ACKED_URL = "# ";

const missing = (error: unknown) => isErrno(error, "ENOENT");
const ignoreMissing = (error: unknown) => { if (!missing(error)) throw error; };
const validRequest = (r: SpooledRequest | undefined): r is SpooledRequest => !!r && typeof r.id === "string" && Array.isArray(r.blocks);
const tighten = (path: string, mode: number) => chmod(path, mode).catch(ignoreMissing);
const move = (from: string, to: string) => rename(from, to).catch(ignoreMissing);
const list = (dir: string) => readdir(dir).catch((e) => (missing(e) ? [] : Promise.reject(e)));
const writePrivate = (file: string, data: string) => writeFileAtomic(file, data, { mode: FILE_MODE, sync: false });

async function readJson<T>(file: string): Promise<T | undefined> {
	try { return JSON.parse(await readFile(file, "utf8")) as T; } catch (error) {
		if (missing(error) || error instanceof SyntaxError) return undefined;
		throw error;
	}
}

function parseServerInfo(raw: unknown): ServerInfo | undefined {
	if (!isRecord(raw) || typeof raw.url !== "string" || !Array.isArray(raw.features)) return undefined;
	return { url: raw.url, features: raw.features.filter((f): f is string => typeof f === "string") };
}

/** Local state under `<agentDir>/pika/`: stream cursors, request/blob spool, parked items, acked hashes, server info. */
export class Store {
	readonly streams: string;
	readonly done: string;
	readonly requests: string;
	readonly blobs: string;
	readonly parked: string;
	readonly ackedLog: string;
	readonly serverInfo: string;

	constructor(readonly dir: string) {
		this.streams = join(dir, "streams");
		this.done = join(dir, "streams", "done");
		this.requests = join(dir, "spool", "requests");
		this.blobs = join(dir, "spool", "blobs");
		this.parked = join(dir, "spool", "parked");
		this.ackedLog = join(dir, "acked.log");
		this.serverInfo = join(dir, "server.json");
	}

	async init(): Promise<void> {
		const spool = join(this.dir, "spool");
		for (const dir of [this.done, this.requests, this.blobs, this.parked]) await mkdir(dir, { recursive: true, mode: DIR_MODE });
		for (const dir of [this.dir, this.streams, this.done, spool, this.requests, this.blobs, this.parked]) await tighten(dir, DIR_MODE);
		await tighten(this.ackedLog, FILE_MODE);
		await tighten(this.serverInfo, FILE_MODE);
		const cutoff = Date.now() - 60_000;
		for (const dir of [this.streams, spool, this.requests, this.blobs, this.parked]) {
			const entries = await readdir(dir, { withFileTypes: true }).catch((e) => (missing(e) ? [] : Promise.reject(e)));
			for (const entry of entries) {
				if (!entry.isFile()) continue;
				const file = join(dir, entry.name);
				if (entry.name.endsWith(".tmp")) {
					const info = await stat(file).catch(() => undefined);
					if (info && info.mtimeMs < cutoff) { await rm(file, { force: true }).catch(() => undefined); continue; }
				}
				await tighten(file, FILE_MODE);
			}
		}
	}

	private streamFile = (dir: string, key: string) => join(dir, `${encodeURIComponent(key)}.json`);

	async loadActiveStreams(): Promise<StreamState[]> {
		const states: StreamState[] = [];
		for (const name of await list(this.streams)) {
			if (!name.endsWith(".json")) continue;
			const state = await readJson<StreamState>(join(this.streams, name));
			if (state && typeof state.key === "string" && typeof state.path === "string" && Number.isSafeInteger(state.length)) states.push(state);
		}
		return states;
	}

	async findStream(key: string): Promise<StreamState | undefined> {
		return (await readJson<StreamState>(this.streamFile(this.streams, key))) ?? (await readJson<StreamState>(this.streamFile(this.done, key)));
	}

	saveStream(state: StreamState): Promise<void> { return writePrivate(this.streamFile(this.streams, state.key), JSON.stringify(state)); }
	async archiveStream(state: StreamState): Promise<void> {
		await writePrivate(this.streamFile(this.done, state.key), JSON.stringify(state));
		await unlink(this.streamFile(this.streams, state.key)).catch(ignoreMissing);
	}
	deleteStream(key: string): Promise<void> { return rm(this.streamFile(this.streams, key), { force: true }); }

	async loadRequests(): Promise<SpooledRequest[]> {
		const records: { record: SpooledRequest; mtime: number }[] = [];
		for (const name of await list(this.requests)) {
			if (!name.endsWith(".json")) continue;
			const file = join(this.requests, name);
			const [record, info] = await Promise.all([readJson<SpooledRequest>(file), stat(file).catch(() => undefined)]);
			if (validRequest(record)) records.push({ record, mtime: info?.mtimeMs ?? 0 });
		}
		return records.sort((a, b) => a.mtime - b.mtime).map(({ record }) => record);
	}

	async loadRequest(id: string): Promise<SpooledRequest | undefined> {
		if (!REQUEST_ID.test(id)) return undefined;
		const record = await readJson<SpooledRequest>(join(this.requests, `${id}.json`));
		return validRequest(record) ? record : undefined;
	}

	async saveRequest(record: SpooledRequest): Promise<number> {
		if (!REQUEST_ID.test(record.id)) throw new Error(`invalid request id ${record.id}`);
		const text = JSON.stringify(record);
		await writePrivate(join(this.requests, `${record.id}.json`), text);
		return Buffer.byteLength(text);
	}

	async deleteRequest(id: string): Promise<void> { if (REQUEST_ID.test(id)) await rm(join(this.requests, `${id}.json`), { force: true }); }

	async listBlobs(): Promise<{ hash: string; size: number; mtimeMs: number }[]> {
		const blobs: { hash: string; size: number; mtimeMs: number }[] = [];
		for (const name of await list(this.blobs)) {
			if (!HASH.test(name)) continue;
			const info = await stat(join(this.blobs, name)).catch(() => undefined);
			if (info) blobs.push({ hash: name, size: info.size, mtimeMs: info.mtimeMs });
		}
		return blobs;
	}

	async saveBlob(hash: string, text: string): Promise<void> {
		if (!HASH.test(hash)) throw new Error(`invalid blob hash ${hash}`);
		await writePrivate(join(this.blobs, hash), text);
	}
	async readBlob(hash: string): Promise<string | undefined> {
		return HASH.test(hash) ? readFile(join(this.blobs, hash), "utf8").catch((e) => (missing(e) ? undefined : Promise.reject(e))) : undefined;
	}
	async deleteBlob(hash: string): Promise<void> { if (HASH.test(hash)) await rm(join(this.blobs, hash), { force: true }); }

	async listParked(): Promise<Map<string, number>> {
		const parked = new Map<string, number>();
		for (const name of await list(this.parked)) {
			if (name.endsWith(".tmp")) continue;
			const info = await stat(join(this.parked, name)).catch(() => undefined);
			if (info) parked.set(name, info.size);
		}
		return parked;
	}

	async parkBlob(hash: string): Promise<void> { if (HASH.test(hash)) await move(join(this.blobs, hash), join(this.parked, hash)); }
	async parkRequest(id: string): Promise<void> { if (REQUEST_ID.test(id)) await move(join(this.requests, `${id}.json`), join(this.parked, `${id}.json`)); }
	parkDocument(name: string, content: string): Promise<void> { return writePrivate(join(this.parked, name), content); }

	async loadAcked(): Promise<{ url?: string; hashes: string[] }> {
		const text = await readFile(this.ackedLog, "utf8").catch((e) => (missing(e) ? "" : Promise.reject(e)));
		const lines = text.split("\n");
		const url = lines[0]?.startsWith(ACKED_URL) ? lines[0].slice(ACKED_URL.length) : undefined;
		const hashes = lines.filter((line) => HASH.test(line));
		const kept = [...new Set(hashes.slice(-MAX_ACKED))];
		if (url !== undefined && hashes.length > 2 * MAX_ACKED) await this.rewriteAcked(url, kept);
		return { url, hashes: kept };
	}

	async appendAcked(hashes: readonly string[]): Promise<void> {
		if (!hashes.length) return;
		await appendFile(this.ackedLog, hashes.map((hash) => `${hash}\n`).join(""), { mode: FILE_MODE });
		await chmod(this.ackedLog, FILE_MODE);
	}
	rewriteAcked(url: string, hashes: readonly string[]): Promise<void> {
		return writePrivate(this.ackedLog, `${ACKED_URL}${url}\n${hashes.map((hash) => `${hash}\n`).join("")}`);
	}

	loadServerInfoSync(): ServerInfo | undefined {
		try { return parseServerInfo(JSON.parse(readFileSync(this.serverInfo, "utf8"))); } catch { return undefined; }
	}
	async loadServerInfo(): Promise<ServerInfo | undefined> { return parseServerInfo(await readJson<unknown>(this.serverInfo)); }
	saveServerInfo(info: ServerInfo): Promise<void> { return writePrivate(this.serverInfo, JSON.stringify(info)); }
}
