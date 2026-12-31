import { type NodeChannel, NodeRequestError } from "./channel";
import { fromBase64Url, LATEX_LIMITS, LIMITS, type NodeEvent, type Requests, type RequestType, type Results, type Stat } from "./contract";

/** `~` and `~/…` on the node, under its home; an absolute path as it is; anything else is undefined. */
export function expandHome(path: string, home: string): string | undefined {
	if (path === "~") return home;
	if (path.startsWith("~/")) return `${home === "/" ? "" : home}/${path.slice(2)}`;
	return path.startsWith("/") ? path : undefined;
}

export type ChangeKind = "change" | "rename" | "gone";

interface WatchEntry {
	/** Undefined while `fs.watch` is in flight. */
	id?: string;
	listeners: Set<(kind: ChangeKind) => void>;
	ready: Promise<boolean>;
}

/** The part of a channel the file layer uses; `NodeChannel` is one. */
export type FilesChannel = Pick<NodeChannel, "request" | "onEvent">;

/**
 * Files on one node over one channel (NODE.md §4 "Files"): requests, and watches shared by path, so a directory
 * shown in the tree and a file open in an editor tab each cost one of the channel's 64 watches however often they are
 * asked for. Watches end with the channel; a new channel gets a new `NodeFiles`.
 */
export class NodeFiles {
	readonly channel: FilesChannel;
	/** The node keeps symbolic links and accepts one of two writes at once: files may save by themselves. */
	readonly safeWrite: boolean;
	readonly fileReview: boolean;
	/** The node supports Review on LaTeX/Typst folders (`review-folder` capability). */
	readonly folderReview: boolean;
	/** The node supports read-only Git history and post-HEAD draft snapshots (`file-history` capability). */
	readonly fileHistory: boolean;
	/** The node supports ranged binary reads (`fs.readBytes`) for Typst folder images and assets. */
	readonly canReadBytes: boolean;
	/** The node enforces the strict web-page allowlist (`fs.readBytes(..., webPage: true)`) and returns `realRoot` on `fs.list`. */
	readonly canReadWebPage: boolean;
	#watches = new Map<string, WatchEntry>();
	#byId = new Map<string, string>();
	#stop: () => void;

	constructor(
		channel: FilesChannel,
		{
			safeWrite = true,
			fileReview = false,
			folderReview = false,
			fileHistory = false,
			canReadBytes = true,
			canReadWebPage = false,
		}: {
			safeWrite?: boolean;
			fileReview?: boolean;
			folderReview?: boolean;
			fileHistory?: boolean;
			canReadBytes?: boolean;
			canReadWebPage?: boolean;
		} = {},
	) {
		this.channel = channel;
		this.safeWrite = safeWrite;
		this.fileReview = fileReview;
		this.folderReview = folderReview;
		this.fileHistory = fileHistory;
		this.canReadBytes = canReadBytes;
		this.canReadWebPage = canReadWebPage;
		this.#stop = channel.onEvent((event) => this.#event(event));
	}

	request<K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> {
		return this.channel.request(type, params);
	}

	#unsupportedHistory<T>(): Promise<T> {
		return Promise.reject(new NodeRequestError({ code: "unsupported", message: "This node does not support file history." }));
	}

	/** Read-only Git history (`git.log`), capability-gated by `file-history`. */
	gitLog(params: Requests["git.log"]): Promise<Results["git.log"]> {
		if (!this.fileHistory) return this.#unsupportedHistory();
		return this.request("git.log", params);
	}

	/** `fs.gitShow` for `HEAD`/`index` or, with `file-history`, a historical commit and its path then. */
	gitShow(params: Requests["fs.gitShow"]): Promise<Results["fs.gitShow"]> {
		if ((params.commit !== undefined || params.pathAtCommit !== undefined) && !this.fileHistory) return this.#unsupportedHistory();
		return this.request("fs.gitShow", params);
	}

	draftList(path: string): Promise<Results["fs.draftList"]> {
		if (!this.fileHistory) return this.#unsupportedHistory();
		return this.request("fs.draftList", { path });
	}

	draftSnapshot(params: Requests["fs.draftSnapshot"]): Promise<Results["fs.draftSnapshot"]> {
		if (!this.fileHistory) return this.#unsupportedHistory();
		return this.request("fs.draftSnapshot", params);
	}

	draftRead(path: string, draftId: string): Promise<Results["fs.draftRead"]> {
		if (!this.fileHistory) return this.#unsupportedHistory();
		return this.request("fs.draftRead", { path, draftId });
	}

	readDir(path: string) {
		return this.request("fs.readDir", { path });
	}

	read(path: string) {
		return this.request("fs.read", { path });
	}

	/** Reads a binary file in chunks via `fs.readBytes`, enforcing `maxBytes` (default 20 MiB) and optional `root` confinement. Retries once if the file changes mid-read. */
	async readBytes(
		path: string,
		options?: { root?: string; webPage?: boolean; maxBytes?: number },
	): Promise<{ bytes: Uint8Array; stat: Stat }> {
		const maxBytes = Math.min(options?.maxBytes ?? LATEX_LIMITS.fileBytes, LATEX_LIMITS.fileBytes);
		const chunkSize = LATEX_LIMITS.chunkBytes;
		const tooLarge = () =>
			new NodeRequestError({
				code: "too_large",
				message: `${baseName(path)} is larger than ${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB and cannot be loaded here.`,
			});

		for (let attempt = 0; attempt < 2; attempt++) {
			const chunks: Uint8Array[] = [];
			let offset = 0;
			let total = 0;
			let firstStat: Stat | undefined;
			let changedMidRead = false;

			for (;;) {
				const length = Math.min(chunkSize, Math.max(1, maxBytes - offset));
				const res = await this.request("fs.readBytes", {
					path,
					offset,
					length,
					...(options?.root ? { root: options.root } : {}),
					...(options?.webPage ? { webPage: true } : {}),
				});
				if (res.size > maxBytes) throw tooLarge();
				if (!firstStat) {
					firstStat = res.stat;
				} else if (res.stat.size !== firstStat.size || res.stat.mtimeMs !== firstStat.mtimeMs) {
					changedMidRead = true;
					break;
				}
				const chunk = res.data.length === 0 ? new Uint8Array(0) : fromBase64Url(res.data);
				if (!chunk) throw new Error(`${baseName(path)} returned invalid binary data from the node.`);
				if (chunk.byteLength > 0) {
					total += chunk.byteLength;
					if (total > maxBytes) throw tooLarge();
					chunks.push(chunk);
					offset += chunk.byteLength;
				}
				if (res.eof || chunk.byteLength === 0) break;
			}

			if (changedMidRead) {
				if (attempt === 0) continue;
				throw new Error(`${path} changed while reading`);
			}

			const bytes =
				chunks.length === 0
					? new Uint8Array(0)
					: chunks.length === 1
						? chunks[0]!
						: (() => {
								const out = new Uint8Array(total);
								let at = 0;
								for (const chunk of chunks) {
									out.set(chunk, at);
									at += chunk.byteLength;
								}
								return out;
							})();
			return { bytes, stat: firstStat ?? { size: total, mtimeMs: 0 } };
		}
		throw new Error(`${path} changed while reading`);
	}

	search(params: Requests["fs.search"]) {
		return this.request("fs.search", params);
	}

	replace(params: Requests["fs.replace"]) {
		return this.request("fs.replace", params);
	}

	/**
	 * Calls `listener` on every `fs.changed` for `path` until the returned function runs. Resolves false when the node
	 * refused the watch (the 64-watch limit, or the path is gone): the caller then shows that it does not refresh.
	 */
	watch(path: string, listener: (kind: ChangeKind) => void): { ready: Promise<boolean>; stop: () => void } {
		let entry = this.#watches.get(path);
		if (!entry) {
			const created: WatchEntry = { listeners: new Set(), ready: Promise.resolve(false) };
			created.ready = this.request("fs.watch", { path }).then(
				({ watch }) => {
					if (this.#watches.get(path) !== created) {
						void this.request("fs.unwatch", { watch }).catch(() => {});
						return false;
					}
					created.id = watch;
					this.#byId.set(watch, path);
					return true;
				},
				() => {
					if (this.#watches.get(path) === created) this.#watches.delete(path);
					return false;
				},
			);
			this.#watches.set(path, created);
			entry = created;
		}
		const held = entry;
		held.listeners.add(listener);
		let stopped = false;
		return {
			ready: held.ready,
			stop: () => {
				if (stopped) return;
				stopped = true;
				held.listeners.delete(listener);
				if (held.listeners.size > 0 || this.#watches.get(path) !== held) return;
				this.#watches.delete(path);
				if (held.id) {
					this.#byId.delete(held.id);
					void this.request("fs.unwatch", { watch: held.id }).catch(() => {});
				}
			},
		};
	}

	dispose(): void {
		this.#stop();
		this.#watches.clear();
		this.#byId.clear();
	}

	#event(event: NodeEvent): void {
		if (event.type !== "fs.changed") return;
		const path = this.#byId.get(event.watch);
		if (!path) return;
		const entry = this.#watches.get(path);
		if (event.kind === "gone") {
			// The node ended the watch.
			this.#byId.delete(event.watch);
			if (entry?.id === event.watch) this.#watches.delete(path);
		}
		for (const listener of [...(entry?.listeners ?? [])]) listener(event.kind);
	}
}

export function decodeText(encoding: "utf8" | "base64", data: string): string {
	if (encoding === "utf8") return data;
	const bytes = fromBase64Url(data);
	return bytes ? new TextDecoder().decode(bytes) : "";
}

/**
 * Lexically normalizes redundant POSIX path segments (`.`, `..`, repeated slashes, trailing slash except `/`)
 * without resolving symlinks, so equivalent spellings share one tab key and Monaco model URI.
 */
export function normalizePosixPath(path: string): string {
	if (!path) return path;
	const isAbsolute = path.startsWith("/");
	const parts = path.split("/");
	const out: string[] = [];
	for (const part of parts) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
			else if (!isAbsolute) out.push("..");
			continue;
		}
		out.push(part);
	}
	if (isAbsolute) return `/${out.join("/")}`;
	return out.join("/") || ".";
}

/** The part of a path after its last slash. */
export const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1) || path;

/** The directory holding `path` (`/` for a top-level entry). */
export const dirName = (path: string): string => path.slice(0, Math.max(1, path.lastIndexOf("/")));

export const joinPath = (dir: string, name: string): string => (dir === "/" ? `/${name}` : `${dir}/${name}`);

/** `child` is `parent` or inside it. */
export const within = (child: string, parent: string): boolean => child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);

export const READ_LIMIT_LABEL = `${Math.round(LIMITS.maxReadBytes / 1024)} KiB`;
