import { chmod, mkdir, readdir, readFile, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { isErrno } from "./util.ts";

export type StreamKind = "session" | "herder-journal";

export interface StreamState {
	key: string; kind: StreamKind; path: string; length: number;
	meta?: Record<string, unknown>; stopped?: string; docs?: Record<string, string>; docsUrl?: string; updatedAt: string;
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const missing = (error: unknown) => isErrno(error, "ENOENT");
const ignoreMissing = (error: unknown) => { if (!missing(error)) throw error; };
const tighten = (path: string, mode: number) => chmod(path, mode).catch(ignoreMissing);
const list = (dir: string) => readdir(dir).catch((e) => (missing(e) ? [] : Promise.reject(e)));
const writePrivate = (file: string, data: string) => writeFileAtomic(file, data, { mode: FILE_MODE, sync: false });

async function readJson<T>(file: string): Promise<T | undefined> {
	try { return JSON.parse(await readFile(file, "utf8")) as T; } catch (error) {
		if (missing(error) || error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** Local state under `<spoolDir>/`: stream cursors and parked oversized documents. */
export class Store {
	readonly streams: string;
	readonly done: string;
	readonly parked: string;

	constructor(readonly dir: string) {
		this.streams = join(dir, "streams");
		this.done = join(dir, "streams", "done");
		this.parked = join(dir, "spool", "parked");
	}

	async init(): Promise<void> {
		const spool = join(this.dir, "spool");
		for (const dir of [this.done, this.parked]) await mkdir(dir, { recursive: true, mode: DIR_MODE });
		for (const dir of [this.dir, this.streams, this.done, spool, this.parked]) await tighten(dir, DIR_MODE);
		const cutoff = Date.now() - 60_000;
		for (const dir of [this.streams, spool, this.parked]) {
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

	async listParked(): Promise<Map<string, number>> {
		const parked = new Map<string, number>();
		for (const name of await list(this.parked)) {
			if (name.endsWith(".tmp")) continue;
			const info = await stat(join(this.parked, name)).catch(() => undefined);
			if (info) parked.set(name, info.size);
		}
		return parked;
	}

	parkDocument(name: string, content: string): Promise<void> { return writePrivate(join(this.parked, name), content); }
}
