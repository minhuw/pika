/**
 * One PTY with its headless `libghostty-vt` screen. The headless emulator is the PTY's only query answerer (its
 * `WRITE_PTY` replies go back to the PTY) and is serialized for snapshots. Output is cut into numbered chunks
 * (`seqIn`); each chunk is applied synchronously to the headless screen so `seqApplied` stays exact for every
 * snapshot.
 */
import { execFile } from "node:child_process";
import { readlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { LIMITS, timing, type Signal, type Snapshot } from "@pika/protocol/protocol";
import type { IPty } from "node-pty";
import { GhosttyHeadless } from "./ghostty.ts";
import { LogFile } from "./logfile.ts";
import { checkInternals, serializeScreen } from "./snapshot.ts";
import { applyWidths } from "./widths.ts";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");

const SCROLLBACK = 1_000;

/**
 * A process's working directory: `/proc/<pid>/cwd` on Linux, `lsof` on macOS (which has no procfs). Undefined when
 * the process is gone or the platform tells nothing.
 */
export async function processCwd(pid: number): Promise<string | undefined> {
	return (await processCwds([pid], 2_000)).get(pid);
}

/** Working directories of several processes, with one `lsof` on macOS; a process that tells nothing is left out. */
export async function processCwds(pids: number[], timeout = 5_000): Promise<Map<number, string>> {
	const cwds = new Map<number, string>();
	if (pids.length === 0) return cwds;
	if (process.platform === "linux") {
		await Promise.all(
			pids.map(async (pid) => {
				try {
					const cwd = await readlink(`/proc/${pid}/cwd`);
					if (cwd) cwds.set(pid, cwd);
				} catch {
					/* gone or unreadable */
				}
			}),
		);
		return cwds;
	}
	if (process.platform !== "darwin") return cwds;
	// lsof exits 1 when one of the processes is gone, and still lists the others.
	const listed = await new Promise<string>((resolve) => {
		execFile("/usr/sbin/lsof", ["-a", "-p", pids.join(","), "-d", "cwd", "-Fpn"], { timeout }, (error, stdout) =>
			resolve(error?.killed ? "" : (stdout ?? "")),
		);
	});
	let pid: number | undefined;
	for (const row of listed.split("\n")) {
		if (row.startsWith("p")) pid = Number(row.slice(1));
		else if (row.startsWith("n/") && pid !== undefined) cwds.set(pid, row.slice(1));
	}
	return cwds;
}
const LOG_BYTES = 8 * 1024 * 1024;
const OUTPUT_EARLY_FLUSH_BYTES = 24 * 1024;
const MAX_DEDUPER_EPOCHS_PER_CLIENT = 4;
const MAX_DEDUPER_CLIENTS = 64;

export interface TerminalHooks {
	output(seq: number, data: string): void;
	title(title: string): void;
	exit(code: number | null, signal: string | null): void;
}

export interface TerminalOptions {
	file: string;
	args: string[];
	cwd: string;
	env: Record<string, string>;
	cols: number;
	rows: number;
	logPath: string;
	hooks: TerminalHooks;
}

const SIGNAL_NAMES = new Map(Object.entries(constants.signals).map(([name, number]) => [number, name]));

/** Splits text into pieces of at most `max` UTF-8 bytes without cutting a surrogate pair. */
export function chunks(text: string, max: number): string[] {
	const out: string[] = [];
	let start = 0;
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		const pair = code >= 0xd800 && code <= 0xdbff && i + 1 < text.length;
		const size = code < 0x80 ? 1 : code < 0x800 ? 2 : pair ? 4 : 3;
		if (bytes + size > max) {
			out.push(text.slice(start, i));
			start = i;
			bytes = 0;
		}
		bytes += size;
		if (pair) i++;
	}
	if (start < text.length) out.push(text.slice(start));
	return out;
}

export class Terminal {
	readonly pid: number;
	cols: number;
	rows: number;
	title = "";
	exited: { code: number | null; signal: string | null } | undefined;
	seqIn = 0;
	seqApplied = 0;
	#pty: IPty;
	#screen: GhosttyHeadless;
	#screenDisposed = false;
	#frozenSnapshot: Snapshot | undefined;
	#hooks: TerminalHooks;
	#log: LogFile;
	#pending = "";
	#pendingBytes = 0;
	#disposed = false;
	#flushing: NodeJS.Timeout | undefined;

	constructor(options: TerminalOptions) {
		this.cols = options.cols;
		this.rows = options.rows;
		this.#hooks = options.hooks;
		this.#log = new LogFile(options.logPath, LOG_BYTES);
		// Reply-affecting options and widths must match the web UI's libghostty-vt terminal (title reports stay off).
		this.#screen = new GhosttyHeadless({ cols: options.cols, rows: options.rows, scrollback: SCROLLBACK });
		applyWidths(this.#screen);
		checkInternals(this.#screen);
		this.#screen.onTitle((title) => {
			this.title = title;
			this.#hooks.title(title);
		});
		this.#pty = pty.spawn(options.file, options.args, {
			name: "xterm-256color",
			cols: options.cols,
			rows: options.rows,
			cwd: options.cwd,
			env: options.env,
			encoding: "utf8",
		});
		this.pid = this.#pty.pid;
		// The headless terminal's replies to queries (DA1, CPR, DECRQM, Kitty ?u, …) go to the PTY, never user input.
		this.#screen.onData((reply) => {
			if (!this.exited) this.#pty.write(reply);
		});
		this.#pty.onData((data) => {
			this.#pending += data;
			this.#pendingBytes += Buffer.byteLength(data, "utf8");
			if (this.#pendingBytes >= OUTPUT_EARLY_FLUSH_BYTES) {
				this.#flush();
				return;
			}
			if (!this.#flushing) {
				this.#flushing = setTimeout(() => this.#flush(), timing.outputFlushMs);
				this.#flushing.unref?.();
			}
		});
		this.#pty.onExit(({ exitCode, signal }) => {
			this.#flush();
			const name = signal ? (SIGNAL_NAMES.get(signal) ?? `SIG${signal}`) : null;
			this.exited = { code: name ? null : exitCode, signal: name };
			if (!this.#disposed && !this.#screenDisposed) {
				try {
					this.#frozenSnapshot = this.#serialize(this.seqApplied);
				} catch {
					// Keep undefined if serialization fails (e.g. snapshot too large); snapshot() will report error.
				}
				this.#disposeScreen();
			}
			this.#log.close();
			this.#hooks.exit(this.exited.code, this.exited.signal);
		});
	}

	#disposeScreen(): void {
		if (this.#screenDisposed) return;
		this.#screenDisposed = true;
		this.#screen.dispose();
	}

	#flush(): void {
		if (this.#flushing) clearTimeout(this.#flushing);
		this.#flushing = undefined;
		const text = this.#pending;
		this.#pending = "";
		this.#pendingBytes = 0;
		if (!text || this.#disposed || this.#screenDisposed) return;
		for (const piece of chunks(text, LIMITS.maxOutputChunkBytes)) {
			if (this.#disposed || this.#screenDisposed) return;
			const seq = ++this.seqIn;
			this.#log.append(Buffer.from(piece, "utf8"));
			this.#screen.write(piece, () => {
				this.seqApplied = seq;
			});
			this.#hooks.output(seq, piece);
		}
	}

	#serialize(seq: number): Snapshot {
		return { data: serializeScreen(this.#screen), cols: this.#screen.cols, rows: this.#screen.rows, outputSequence: seq };
	}

	/** The screen once the headless terminal has parsed every chunk read so far. */
	snapshot(): Promise<Snapshot> {
		if (this.#disposed) return Promise.reject(new Error("terminal removed"));
		this.#flush();
		if (this.#disposed) return Promise.reject(new Error("terminal removed"));
		if (this.#frozenSnapshot) return Promise.resolve(this.#frozenSnapshot);
		if (this.#screenDisposed) return Promise.reject(new Error("terminal screen disposed"));
		try {
			return Promise.resolve(this.#serialize(this.seqApplied));
		} catch (error) {
			return Promise.reject(error);
		}
	}

	write(data: string): void {
		if (!this.exited) this.#pty.write(data);
	}

	resize(cols: number, rows: number): void {
		this.cols = cols;
		this.rows = rows;
		if (!this.#screenDisposed) this.#screen.resize(cols, rows);
		if (!this.exited) this.#pty.resize(cols, rows);
	}

	kill(signal: Signal = "SIGTERM"): void {
		if (!this.exited) this.#pty.kill(signal);
	}

	/** Frees the headless screen and deletes the raw log; the terminal must have exited. */
	dispose(): void {
		this.#disposed = true;
		this.#frozenSnapshot = undefined;
		if (this.#flushing) {
			clearTimeout(this.#flushing);
			this.#flushing = undefined;
		}
		this.#disposeScreen();
		this.#log.remove();
	}
}

/**
 * Single-writer `(writerEpoch, inSeq)` at-most-once input deduplicator across `pika-term/1` <-> Plane 1 failover
 * (RFC-005 §3.5.2). Assigns a monotonic `writerEpoch` per `(clientKey, terminalId)` transport attach and tracks
 * the highest applied `inSeq` per epoch so unacknowledged keystrokes replayed across transport switchover are
 * written to the PTY at most once while every duplicate still receives `term.input_ack`.
 */
export class TerminalInputDeduper {
	#nextEpoch = new Map<string, number>();
	#appliedByEpoch = new Map<string, Map<number, number>>();

	#touchClient(clientKey: string): Map<number, number> {
		let epochs = this.#appliedByEpoch.get(clientKey);
		if (epochs) {
			this.#appliedByEpoch.delete(clientKey);
			this.#appliedByEpoch.set(clientKey, epochs);
			return epochs;
		}
		while (this.#appliedByEpoch.size >= MAX_DEDUPER_CLIENTS) {
			const oldest = this.#appliedByEpoch.keys().next().value;
			if (oldest === undefined) break;
			this.#appliedByEpoch.delete(oldest);
			this.#nextEpoch.delete(oldest);
		}
		epochs = new Map();
		this.#appliedByEpoch.set(clientKey, epochs);
		return epochs;
	}

	#trimEpochs(epochs: Map<number, number>, maxSize: number): void {
		while (epochs.size > maxSize) {
			const oldest = epochs.keys().next().value;
			if (oldest === undefined) break;
			epochs.delete(oldest);
		}
	}

	/** Issues the next monotonic `writerEpoch` for a `(clientKey, terminalId)` attachment. */
	assignEpoch(clientKey: string): number {
		const epoch = (this.#nextEpoch.get(clientKey) ?? 0) + 1;
		this.#nextEpoch.set(clientKey, epoch);
		const epochs = this.#touchClient(clientKey);
		// Keep the latest 4 epochs so in-flight replays from an immediately prior transport still deduplicate cleanly.
		this.#trimEpochs(epochs, MAX_DEDUPER_EPOCHS_PER_CLIENT - 1);
		epochs.set(epoch, 0);
		return epoch;
	}

	/**
	 * Checks whether `(writerEpoch, inSeq)` should be applied to the PTY.
	 * Returns `{ apply: true, upToInSeq }` on first delivery, or `{ apply: false, upToInSeq }` for a duplicate.
	 */
	accept(clientKey: string, writerEpoch: number, inSeq: number): { apply: boolean; upToInSeq: number } {
		const epochs = this.#touchClient(clientKey);
		const prev = epochs.get(writerEpoch) ?? 0;
		if (inSeq <= prev) {
			return { apply: false, upToInSeq: prev };
		}
		if (epochs.has(writerEpoch)) {
			epochs.delete(writerEpoch);
		} else {
			this.#trimEpochs(epochs, MAX_DEDUPER_EPOCHS_PER_CLIENT - 1);
		}
		epochs.set(writerEpoch, inSeq);
		return { apply: true, upToInSeq: inSeq };
	}

	/** Evicts tracked epoch state when a client disconnects from this terminal. */
	removeClient(clientKey: string): void {
		this.#appliedByEpoch.delete(clientKey);
		this.#nextEpoch.delete(clientKey);
	}
}
