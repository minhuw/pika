import { createHash } from "node:crypto";
import { ChannelClosed, NodeRequestError } from "../../src/nodes/channel";
import type { NodeEvent, Requests, RequestType, Results, Stat } from "../../src/nodes/contract";
import { NodeFiles } from "../../src/nodes/files";

const NOTES = "/repo/notes.md";

/** A node with one work tree, on a disk that a test writes to as any program would. */
export class Disk {
	files = new Map<string, Buffer>();
	head = new Map<string, string>();
	branch = "main";
	writes: { data: string; expected: unknown }[] = [];
	watches = new Map<string, string>();
	/** Why every write fails now. */
	broken?: string;
	/** The next write is done, but its answer is lost. */
	loseAnswer = false;
	/** Writes are done, but no answer comes as long as this is set. */
	silent = false;
	/** Writes are lost on the way. */
	swallow = false;
	/** The commit of a checkout without a branch. */
	detached?: string;
	/** Git does not answer. */
	noGit = false;
	/** The node is one that does not tell `ctimeMs`. */
	noCtime = false;
	mtimes = new Map<string, number>();
	ctimes = new Map<string, number>();
	#time = 1;
	/** Paths that escape their allowed root (e.g. symlinks pointing outside the repository). */
	outsideRoots = new Set<string>();
	/** Paths treated as exceeding the binary read size limit. */
	tooLarge = new Set<string>();
	/** Calls recorded for `fs.readBytes`. */
	readBytesCalls: { path: string; root?: string }[] = [];
	/** Runs before a write is checked, as another window that is faster. */
	beforeWrite?: () => void;
	#listeners = new Set<(event: NodeEvent) => void>();
	#ids = 0;

	connect(options?: { safeWrite?: boolean }): NodeFiles {
		this.watches.clear();
		this.#listeners.clear();
		return new NodeFiles(
			{
				request: async <K extends RequestType>(type: K, params: Requests[K]) => this.#answer(type, params) as Results[K],
				onEvent: (listener) => {
					this.#listeners.add(listener);
					return () => this.#listeners.delete(listener);
				},
			},
			options,
		);
	}
	stat(path: string): Stat | undefined {
		const data = this.files.get(path);
		return (
			data && {
				size: data.length,
				mtimeMs: this.mtimes.get(path) ?? 1,
				...(this.noCtime ? {} : { ctimeMs: this.ctimes.get(path) ?? 1 }),
				hash: createHash("sha256").update(data).digest("hex"),
			}
		);
	}
	text(path = NOTES) {
		return this.files.get(path)?.toString("utf8");
	}
	put(data: string | Buffer, path = NOTES) {
		this.files.set(path, Buffer.from(data as string));
		this.mtimes.set(path, ++this.#time);
		this.ctimes.set(path, this.#time);
		this.#emit(path, "change");
		this.#emit(path.slice(0, path.lastIndexOf("/")), "rename");
	}
	remove(path = NOTES) {
		this.files.delete(path);
		this.#emit(path, "gone");
		this.#emit(path.slice(0, path.lastIndexOf("/")), "rename");
	}
	#emit(path: string, kind: "change" | "rename" | "gone") {
		for (const [watch, watched] of [...this.watches]) {
			if (watched !== path) continue;
			if (kind === "gone") this.watches.delete(watch);
			for (const listener of [...this.#listeners]) listener({ type: "fs.changed", watch, path, kind });
		}
	}
	#answer(type: RequestType, params: unknown): unknown {
		const { path, ...rest } = params as Requests["fs.write"];
		const fail = (code: string, current?: Stat) =>
			new NodeRequestError({ code: code as never, message: code, ...(current ? { current } : {}) });
		const data = this.files.get(path);
		switch (type) {
			case "fs.read": {
				if (!data) throw fail("not_found");
				if (data.length > 512 * 1024) throw fail("too_large");
				const text = data.toString("utf8");
				return Buffer.from(text).equals(data)
					? { encoding: "utf8", data: text, stat: this.stat(path) }
					: { encoding: "base64", data: data.toString("base64url"), stat: this.stat(path) };
			}
			case "fs.write": {
				if (this.swallow) return new Promise(() => {});
				this.beforeWrite?.();
				this.beforeWrite = undefined;
				this.writes.push({ data: rest.data, expected: rest.expected });
				if (this.broken) throw fail(this.broken);
				const now = this.stat(path);
				const ok =
					"absent" in rest.expected
						? !now
						: "hash" in rest.expected
							? now?.hash === rest.expected.hash
							: now?.mtimeMs === rest.expected.mtimeMs && now.size === rest.expected.size;
				if (!ok) throw fail("conflict", now);
				this.put(rest.data, path);
				if (this.loseAnswer) {
					this.loseAnswer = false;
					throw new ChannelClosed("gone");
				}
				if (this.silent) return new Promise(() => {});
				return { stat: this.stat(path) };
			}
			case "fs.readBytes": {
				const req = params as Requests["fs.readBytes"];
				this.readBytesCalls.push({ path: req.path, ...(req.root ? { root: req.root } : {}) });
				if (this.outsideRoots.has(req.path)) throw fail("outside_roots");
				if (req.root && req.path !== req.root && !req.path.startsWith(`${req.root}/`)) throw fail("outside_roots");
				if (this.tooLarge.has(req.path)) throw fail("too_large");
				if (!data) throw fail("not_found");
				const offset = req.offset ?? 0;
				const length = req.length ?? data.length;
				const slice = data.subarray(offset, offset + length);
				return {
					data: slice.toString("base64url"),
					offset,
					size: data.length,
					eof: offset + slice.length >= data.length,
					stat: this.stat(req.path),
				};
			}
			case "fs.watch": {
				const isDir = path === "/repo" || [...this.files.keys()].some((k) => k.startsWith(`${path}/`));
				if (!data && !isDir) throw fail("not_found");
				const watch = `w${++this.#ids}`;
				this.watches.set(watch, path);
				return { watch };
			}
			case "fs.unwatch":
				this.watches.delete((params as Requests["fs.unwatch"]).watch);
				return {};
			case "git.status":
				if (this.noGit) throw fail("io");
				return { top: "/repo", ...(this.detached ? { head: this.detached } : { branch: this.branch }), entries: [], truncated: false };
			case "fs.gitShow": {
				const head = this.head.get(path);
				if (head === undefined) throw fail("not_found");
				return { encoding: "utf8", data: head };
			}
			default:
				throw fail("unsupported");
		}
	}
}
