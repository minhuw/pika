/**
 * A terminal's raw output on disk: the current generation `<path>` and one previous generation `<path>.1`.
 * Uses asynchronous buffered writes so high-throughput PTY output never blocks the daemon event loop.
 */
import { open, rename, rm, type FileHandle } from "node:fs/promises";

const MAX_PENDING_BYTES = 4 * 1024 * 1024;

export class LogFile {
	readonly path: string;
	#maxBytes: number;
	#handle: FileHandle | undefined;
	#size = 0;
	#queue: Buffer[] = [];
	#head = 0;
	#queuedBytes = 0;
	#closing = false;
	#removing = false;
	#removed = false;
	#draining: Promise<void> | undefined;

	constructor(path: string, maxBytes: number) {
		if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
			throw new Error(`log maxBytes must be a positive integer, got ${maxBytes}`);
		}
		this.path = path;
		this.#maxBytes = maxBytes;
	}

	append(data: Buffer): void {
		if (data.length === 0 || this.#closing || this.#removing) return;
		// Enforce a bounded in-memory pending queue so disk stalls cannot OOM the daemon.
		while (this.#queuedBytes + data.length > MAX_PENDING_BYTES && this.#head < this.#queue.length) {
			const dropped = this.#queue[this.#head++]!;
			this.#queue[this.#head - 1] = undefined as unknown as Buffer;
			this.#queuedBytes -= dropped.length;
		}
		if (this.#head >= 64 && this.#head * 2 >= this.#queue.length) {
			this.#queue = this.#queue.slice(this.#head);
			this.#head = 0;
		}
		if (data.length > MAX_PENDING_BYTES) {
			const tail = data.subarray(data.length - MAX_PENDING_BYTES);
			this.#queue.push(Buffer.from(tail));
			this.#queuedBytes += tail.length;
		} else {
			this.#queue.push(data);
			this.#queuedBytes += data.length;
		}
		this.#scheduleDrain();
	}

	close(): void {
		this.#closing = true;
		this.#scheduleDrain();
	}

	remove(): void {
		this.#removing = true;
		this.#closing = true;
		this.#queue.length = 0;
		this.#head = 0;
		this.#queuedBytes = 0;
		this.#scheduleDrain();
	}

	/** Waits for all queued async writes / close / remove operations to settle. */
	flush(): Promise<void> {
		return this.#draining ?? Promise.resolve();
	}

	#scheduleDrain(): void {
		if (this.#draining) return;
		this.#draining = this.#drain().finally(() => {
			this.#draining = undefined;
			if (this.#head < this.#queue.length || (this.#removing && !this.#removed)) {
				this.#scheduleDrain();
			}
		});
	}

	async #closeHandle(): Promise<void> {
		const handle = this.#handle;
		if (!handle) return;
		this.#handle = undefined;
		await handle.close().catch(() => {});
	}

	async #rotate(): Promise<void> {
		await this.#closeHandle();
		await rename(this.path, `${this.path}.1`).catch(() => {});
		this.#size = 0;
	}

	async #drain(): Promise<void> {
		while (!this.#removing && this.#head < this.#queue.length) {
			const data = this.#queue[this.#head++]!;
			this.#queue[this.#head - 1] = undefined as unknown as Buffer;
			this.#queuedBytes -= data.length;
			if (this.#head === this.#queue.length) {
				this.#queue.length = 0;
				this.#head = 0;
			} else if (this.#head >= 64 && this.#head * 2 >= this.#queue.length) {
				this.#queue = this.#queue.slice(this.#head);
				this.#head = 0;
			}

			let offset = 0;
			while (!this.#removing && offset < data.length) {
				if (this.#size >= this.#maxBytes) {
					await this.#rotate();
				}
				const length = Math.min(this.#maxBytes - this.#size, data.length - offset);
				try {
					this.#handle ??= await open(this.path, "a", 0o600);
					let written = 0;
					while (written < length) {
						const res = await this.#handle.write(data, offset + written, length - written);
						if (res.bytesWritten <= 0) break;
						written += res.bytesWritten;
					}
					this.#size += written;
					offset += length;
				} catch {
					await this.#closeHandle();
					break;
				}
			}
		}

		if (this.#closing || this.#removing) {
			await this.#closeHandle();
		}
		if (this.#removing && !this.#removed) {
			await rm(this.path, { force: true }).catch(() => {});
			await rm(`${this.path}.1`, { force: true }).catch(() => {});
			this.#removed = true;
		}
	}
}
