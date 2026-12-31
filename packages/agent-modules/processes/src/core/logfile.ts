import fs from "node:fs";
import type { LogQuery, LogRead } from "../types.ts";
import { compilePattern, displayLines, formatDisplayLine } from "./text.ts";

const DEFAULT_TAIL = 50;
const MAX_TAIL = 500;
const DEFAULT_MAX_BYTES = 32 * 1024;
const TAIL_BLOCK = 64 * 1024;
const MAX_TAIL_SCAN = 8 * 1024 * 1024;
const WRITE_BATCH_BYTES = 64 * 1024;
const MAX_TAIL_READ_BYTES = 65_536;
const LOG_TAIL_LOOKBEHIND_BYTES = 4_096;

export interface LogTailRead {
	text: string;
	truncated: boolean;
	nextCursor: number;
	totalBytes: number;
}

interface TailSegment {
	path: string;
	globalStart: number;
	globalEnd: number;
}

async function openRegularLogHandle(filePath: string): Promise<fs.promises.FileHandle> {
	let handle: fs.promises.FileHandle;
	try {
		handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP") {
			throw new Error("Log file is a symbolic link; refusing to read it.");
		}
		throw error;
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("Log file is not a regular file; refusing to read it.");
		return handle;
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

async function readRegularLogRange(filePath: string, offset: number, length: number): Promise<Buffer> {
	if (length <= 0) return Buffer.alloc(0);
	const handle = await openRegularLogHandle(filePath);
	try {
		const buffer = Buffer.alloc(length);
		let readOffset = 0;
		while (readOffset < length) {
			const { bytesRead } = await handle.read(buffer, readOffset, length - readOffset, offset + readOffset);
			if (bytesRead <= 0) throw new Error(`Short read from ${filePath}: ${readOffset} of ${length} bytes at ${offset}.`);
			readOffset += bytesRead;
		}
		return buffer;
	} finally {
		await handle.close().catch(() => {});
	}
}

/** Reads a bounded window across retained rotated + current log segments with O_NOFOLLOW + fstat checks. */
async function readTailWindow(segments: readonly TailSegment[], windowStart: number, windowEnd: number): Promise<Buffer> {
	const parts: Buffer[] = [];
	for (const segment of segments) {
		const from = Math.max(windowStart, segment.globalStart);
		const to = Math.min(windowEnd, segment.globalEnd);
		if (from >= to) continue;
		parts.push(await readRegularLogRange(segment.path, from - segment.globalStart, to - from));
	}
	return parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0]! : Buffer.concat(parts);
}

const trimNl = (buf: Buffer) => (buf.at(-1) === 10 ? buf.subarray(0, -1) : buf);

function assertPosInt(value: number, field: string, raw: unknown = value): void {
	if (!Number.isInteger(value) || value <= 0) throw new Error(`${field} must be a positive integer, got ${raw}.`);
}

export function openPrivateAppend(filePath: string): number {
	const fd = fs.openSync(filePath, "a", 0o600);
	try {
		fs.fchmodSync(fd, 0o600);
		return fd;
	} catch (error) {
		fs.closeSync(fd);
		throw error;
	}
}

function closeFdAsync(fd: number): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		fs.close(fd, (err) => (err ? reject(err) : resolve()));
	});
}

async function openPrivateAppendAsync(filePath: string): Promise<number> {
	const fd = await new Promise<number>((resolve, reject) => {
		fs.open(filePath, "a", 0o600, (err, opened) => (err ? reject(err) : resolve(opened)));
	});
	try {
		await new Promise<void>((resolve, reject) => {
			fs.fchmod(fd, 0o600, (err) => (err ? reject(err) : resolve()));
		});
		return fd;
	} catch (error) {
		await closeFdAsync(fd).catch(() => {});
		throw error;
	}
}

async function writeAllAsync(fd: number, data: Buffer): Promise<void> {
	for (let offset = 0; offset < data.length; ) {
		const written = await new Promise<number>((resolve, reject) => {
			fs.write(fd, data, offset, data.length - offset, null, (err, bytesWritten) => (err ? reject(err) : resolve(bytesWritten)));
		});
		if (written <= 0) throw new Error("Short write to log file.");
		offset += written;
	}
}

interface ReadFds {
	cur?: number;
	prev?: number;
}

export class LogFile {
	readonly path: string;
	private readonly maxBytes: number;
	private fd: number | undefined;
	private currentStart = 0;
	private previousStart: number | undefined;
	private diskSize = 0;
	private pending: Buffer[] = [];
	private pendingBytes = 0;
	private inFlight: Buffer | null = null;
	private drainPromise: Promise<void> | null = null;
	private flushTimer: NodeJS.Immediate | undefined;
	private closeRequested = false;
	private removed = false;

	constructor(filePath: string, maxBytes: number, initialFd?: number) {
		assertPosInt(maxBytes, "maxLogBytes");
		this.path = filePath;
		this.maxBytes = maxBytes;
		this.fd = initialFd;
	}

	get bytes(): number {
		return this.diskEnd + (this.inFlight?.length ?? 0) + this.pendingBytes;
	}

	get retainedStart(): number {
		return this.previousStart ?? this.currentStart;
	}

	private get diskEnd(): number {
		return this.currentStart + this.diskSize;
	}

	append(data: Buffer): void {
		if (this.removed || data.length === 0) return;
		this.closeRequested = false;
		this.pending.push(data);
		this.pendingBytes += data.length;
		if (this.pendingBytes >= WRITE_BATCH_BYTES) {
			this.startDrain();
		} else {
			this.scheduleDrain();
		}
	}

	async flush(): Promise<void> {
		if (this.removed) return;
		const target = this.bytes;
		this.startDrain();
		while (this.drainPromise !== null) {
			await this.drainPromise;
			if (this.removed || this.diskEnd >= target || this.pending.length === 0) break;
			this.startDrain();
		}
	}

	/**
	 * Reads a bounded tail window (clampedTailBytes + 4096 lookbehind) across retained rotated + current
	 * log segments, decoding on a UTF-8 boundary and reporting monotonic total-offset cursor/truncation.
	 */
	async tail(maxBytes: number, lookbehindBytes = LOG_TAIL_LOOKBEHIND_BYTES): Promise<LogTailRead> {
		await this.flush();
		const limit = Math.max(1, Math.min(MAX_TAIL_READ_BYTES, Math.floor(Number.isFinite(maxBytes) ? maxBytes : MAX_TAIL_READ_BYTES)));
		const lookbehind = Math.max(0, Math.floor(Number.isFinite(lookbehindBytes) ? lookbehindBytes : 0));
		const retainedStart = this.retainedStart;
		const totalEnd = this.currentStart + this.diskSize;
		const totalBytes = Math.max(0, totalEnd - retainedStart);
		const windowSize = Math.min(totalBytes, limit + lookbehind);
		const windowStart = totalEnd - windowSize;
		const segments: TailSegment[] = [];
		if (this.previousStart !== undefined && this.previousStart < this.currentStart && windowStart < this.currentStart) {
			segments.push({ path: `${this.path}.1`, globalStart: this.previousStart, globalEnd: this.currentStart });
		}
		if (this.currentStart < totalEnd && windowStart < totalEnd) {
			segments.push({ path: this.path, globalStart: this.currentStart, globalEnd: totalEnd });
		}
		const buffer = windowSize > 0 ? await readTailWindow(segments, windowStart, totalEnd) : Buffer.alloc(0);
		let slice = buffer;
		let skip = 0;
		while (skip < slice.length && (slice[skip]! & 0xc0) === 0x80) skip++;
		if (skip > 0) slice = slice.subarray(skip);
		return { text: slice.toString("utf8"), truncated: windowStart > retainedStart, nextCursor: totalEnd, totalBytes };
	}

	async close(): Promise<void> {
		if (this.removed) return;
		this.closeRequested = true;
		this.startDrain();
		while (this.drainPromise !== null) {
			await this.drainPromise;
			if (this.removed || !this.closeRequested) break;
			this.startDrain();
		}
		if (this.fd !== undefined && this.drainPromise === null) {
			const fd = this.fd;
			this.fd = undefined;
			try {
				fs.closeSync(fd);
			} catch {}
		}
	}

	remove(): void {
		this.removed = true;
		this.closeRequested = true;
		if (this.flushTimer !== undefined) {
			clearImmediate(this.flushTimer);
			this.flushTimer = undefined;
		}
		this.pending = [];
		this.pendingBytes = 0;
		if (this.drainPromise === null && this.fd !== undefined) {
			const fd = this.fd;
			this.fd = undefined;
			try {
				fs.closeSync(fd);
			} catch {}
		}
		fs.rmSync(this.path, { force: true });
		fs.rmSync(`${this.path}.1`, { force: true });
	}

	read(query: LogQuery, ended: boolean): LogRead {
		const filter = query.filter === undefined ? undefined : compilePattern(query.filter, "filter");
		const maxBytes = query.maxBytes ?? DEFAULT_MAX_BYTES;
		assertPosInt(maxBytes, "maxBytes");
		return query.cursor === undefined
			? this.readTail(query.tail, maxBytes, filter, ended)
			: this.readFrom(query.cursor, maxBytes, filter, ended);
	}

	private scheduleDrain(): void {
		if (this.drainPromise !== null || this.flushTimer !== undefined) return;
		this.flushTimer = setImmediate(() => {
			this.flushTimer = undefined;
			this.startDrain();
		});
	}

	private startDrain(): void {
		if (this.flushTimer !== undefined) {
			clearImmediate(this.flushTimer);
			this.flushTimer = undefined;
		}
		if (this.drainPromise !== null) return;
		if (this.pending.length === 0 && !this.closeRequested && !this.removed) return;

		let failed = false;
		const promise = this.drainLoop()
			.catch(() => {
				failed = true;
			})
			.finally(() => {
				if (this.drainPromise === promise) this.drainPromise = null;
				if (!failed && !this.removed && (this.pending.length > 0 || this.closeRequested)) {
					this.startDrain();
				}
			});
		this.drainPromise = promise;
	}

	private async drainLoop(): Promise<void> {
		try {
			while (!this.removed && this.pending.length > 0) {
				if (this.diskSize >= this.maxBytes) {
					await this.rotateAsync();
					if (this.removed) break;
				}
				const space = this.maxBytes - this.diskSize;
				const batch = this.takeBatch(Math.min(space, WRITE_BATCH_BYTES));
				this.inFlight = batch;
				if (this.fd === undefined) {
					this.fd = await openPrivateAppendAsync(this.path);
					if (this.removed) {
						this.inFlight = null;
						break;
					}
				}
				await writeAllAsync(this.fd, batch);
				this.diskSize += batch.length;
				this.inFlight = null;
			}

			if (!this.removed && this.closeRequested && this.pending.length === 0) {
				this.closeRequested = false;
				if (this.fd !== undefined) {
					const fd = this.fd;
					this.fd = undefined;
					await closeFdAsync(fd).catch(() => {});
				}
			}
		} catch (error) {
			this.inFlight = null;
			this.pending = [];
			this.pendingBytes = 0;
			this.closeRequested = false;
			if (this.fd !== undefined) {
				const fd = this.fd;
				this.fd = undefined;
				await closeFdAsync(fd).catch(() => {});
			}
			throw error;
		} finally {
			if (this.removed) {
				this.inFlight = null;
				this.pending = [];
				this.pendingBytes = 0;
				this.closeRequested = false;
				if (this.fd !== undefined) {
					const fd = this.fd;
					this.fd = undefined;
					await closeFdAsync(fd).catch(() => {});
				}
				await fs.promises.rm(this.path, { force: true }).catch(() => {});
				await fs.promises.rm(`${this.path}.1`, { force: true }).catch(() => {});
			}
		}
	}

	private takeBatch(limit: number): Buffer {
		if (this.pendingBytes <= limit) {
			const batch = this.pending.length === 1 ? this.pending[0]! : Buffer.concat(this.pending, this.pendingBytes);
			this.pending = [];
			this.pendingBytes = 0;
			return batch;
		}
		const parts: Buffer[] = [];
		let remaining = limit;
		let consumed = 0;
		while (consumed < this.pending.length && remaining > 0) {
			const chunk = this.pending[consumed]!;
			if (chunk.length <= remaining) {
				parts.push(chunk);
				remaining -= chunk.length;
				consumed++;
			} else {
				parts.push(chunk.subarray(0, remaining));
				this.pending[consumed] = chunk.subarray(remaining);
				remaining = 0;
			}
		}
		if (consumed > 0) this.pending.splice(0, consumed);
		const taken = limit - remaining;
		this.pendingBytes -= taken;
		return parts.length === 1 ? parts[0]! : Buffer.concat(parts, taken);
	}

	private async rotateAsync(): Promise<void> {
		if (this.fd !== undefined) {
			const fd = this.fd;
			this.fd = undefined;
			await closeFdAsync(fd);
		}
		if (this.removed) return;
		// Keep rename and offset transition atomic with respect to synchronous reads.
		fs.renameSync(this.path, `${this.path}.1`);
		this.previousStart = this.currentStart;
		this.currentStart += this.diskSize;
		this.diskSize = 0;
	}

	private readFrom(cursor: number, maxBytes: number, filter: RegExp | undefined, ended: boolean): LogRead {
		const total = this.bytes;
		if (!Number.isInteger(cursor) || cursor < 0 || cursor > total) throw new Error(`Cursor ${cursor} is outside the log (0..${total}).`);
		const truncated = cursor < this.retainedStart;
		let start = Math.max(cursor, this.retainedStart);
		if (truncated && start > 0) {
			const head = this.range(start, Math.min(total, start + maxBytes));
			const nl = head.indexOf(10);
			if (nl < 0) return { lines: [], nextCursor: start + head.length, truncated, more: start + head.length < total };
			start += nl + 1;
		}
		const end = Math.min(total, start + maxBytes);
		const chunk = this.range(start, end);
		let take = chunk.lastIndexOf(10) + 1;
		if ((end === total && ended) || (take === 0 && end < total)) take = chunk.length;
		const decoded = take === 0 ? [] : displayLines(trimNl(chunk.subarray(0, take)));
		const lines = filter ? decoded.filter((line) => filter.test(line)) : decoded;
		return { lines, nextCursor: start + take, truncated, more: end < total };
	}

	private readTail(tail: number | undefined, maxBytes: number, filter: RegExp | undefined, ended: boolean): LogRead {
		const wanted = Math.min(tail ?? DEFAULT_TAIL, MAX_TAIL);
		assertPosInt(wanted, "tail", tail);
		const total = this.bytes;
		const retainedStart = this.retainedStart;
		if (total <= retainedStart) {
			return { lines: [], nextCursor: total, truncated: false, more: false };
		}

		const matchedReversed: string[] = [];
		let matchedBytes = 0;
		let done = false;
		let start = total;
		let lastNlAbs = -1;
		let isFirstBlock = true;
		let emptyAfterTrim = false;
		const carryParts: Buffer[] = [];

		const pushLine = (lineBuf: Buffer): boolean => {
			const formatted = formatDisplayLine(lineBuf.toString("utf8"));
			if (filter && !filter.test(formatted)) return false;
			const lineBytes = Buffer.byteLength(formatted) + 1;
			if (matchedBytes + lineBytes > maxBytes) {
				done = true;
				return true;
			}
			matchedReversed.push(formatted);
			matchedBytes += lineBytes;
			if (matchedReversed.length >= wanted) {
				done = true;
				return true;
			}
			return false;
		};

		const emitLine = (prefix: Buffer): boolean => {
			let lineBuf: Buffer;
			if (carryParts.length === 0) {
				lineBuf = prefix;
			} else if (prefix.length === 0 && carryParts.length === 1) {
				lineBuf = carryParts[0]!;
				carryParts.length = 0;
			} else {
				carryParts.reverse();
				lineBuf = prefix.length > 0 ? Buffer.concat([prefix, ...carryParts]) : Buffer.concat(carryParts);
				carryParts.length = 0;
			}
			return pushLine(lineBuf);
		};

		const fds: ReadFds = {};
		try {
			while (!done && start > retainedStart && total - start < MAX_TAIL_SCAN) {
				const from = Math.max(retainedStart, start - TAIL_BLOCK);
				let block = this.range(from, start, fds);
				if (lastNlAbs < 0) {
					const nl = block.lastIndexOf(10);
					if (nl >= 0) lastNlAbs = from + nl;
				}
				if (isFirstBlock) {
					isFirstBlock = false;
					if (block.length > 0 && block[block.length - 1] === 10) {
						block = block.subarray(0, block.length - 1);
						if (block.length === 0 && from === retainedStart) {
							emptyAfterTrim = true;
							start = from;
							break;
						}
					}
				}

				let end = block.length;
				while (end > 0) {
					const nl = block.lastIndexOf(10, end - 1);
					if (nl < 0) break;
					if (emitLine(block.subarray(nl + 1, end))) {
						end = nl;
						break;
					}
					end = nl;
				}

				if (!done && end > 0) {
					// Copy only the small boundary fragment so the rest of the 64 KiB block can be GC'd.
					const frag = block.subarray(0, end);
					carryParts.push(end < block.length ? Buffer.from(frag) : frag);
				}
				start = from;
			}
		} finally {
			if (fds.cur !== undefined) fs.closeSync(fds.cur);
			if (fds.prev !== undefined) fs.closeSync(fds.prev);
		}

		if (!done && !emptyAfterTrim && start === retainedStart) {
			emitLine(Buffer.alloc(0));
		}

		matchedReversed.reverse();
		return {
			lines: matchedReversed,
			nextCursor: ended ? total : lastNlAbs < 0 ? start : lastNlAbs + 1,
			truncated: false,
			more: false,
		};
	}

	private sliceMemory(from: number, to: number): Buffer {
		const start = from - this.diskEnd;
		const end = to - this.diskEnd;
		if (start >= end) return Buffer.alloc(0);
		const parts: Buffer[] = [];
		let cursor = 0;
		const visit = (buf: Buffer) => {
			const next = cursor + buf.length;
			if (next > start && cursor < end) {
				const sliceStart = Math.max(0, start - cursor);
				const sliceEnd = Math.min(buf.length, end - cursor);
				parts.push(buf.subarray(sliceStart, sliceEnd));
			}
			cursor = next;
		};
		if (this.inFlight) visit(this.inFlight);
		for (const chunk of this.pending) {
			if (cursor >= end) break;
			visit(chunk);
		}
		return parts.length === 1 ? parts[0]! : Buffer.concat(parts, end - start);
	}

	private range(from: number, to: number, fds?: ReadFds): Buffer {
		if (from >= to) return Buffer.alloc(0);
		const parts: Buffer[] = [];
		if (this.previousStart !== undefined && from < this.currentStart) {
			parts.push(readSlice(`${this.path}.1`, from - this.previousStart, Math.min(to, this.currentStart) - from, fds, "prev"));
		}
		const diskEnd = this.diskEnd;
		if (to > this.currentStart && from < diskEnd) {
			const begin = Math.max(from, this.currentStart);
			parts.push(readSlice(this.path, begin - this.currentStart, Math.min(to, diskEnd) - begin, fds, "cur"));
		}
		if (to > diskEnd) {
			const begin = Math.max(from, diskEnd);
			parts.push(this.sliceMemory(begin, to));
		}
		return parts.length === 1 ? parts[0]! : Buffer.concat(parts, to - from);
	}
}

function readSlice(filePath: string, position: number, length: number, fds?: ReadFds, slot?: keyof ReadFds): Buffer {
	const buffer = Buffer.alloc(length);
	let fd = fds && slot ? fds[slot] : undefined;
	const ownFd = fd === undefined;
	if (ownFd) {
		fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
		if (fds && slot) fds[slot] = fd;
	}
	try {
		let offset = 0;
		while (offset < length) {
			const read = fs.readSync(fd!, buffer, offset, length - offset, position + offset);
			if (read <= 0) throw new Error(`Short read from ${filePath}: ${offset} of ${length} bytes at ${position}.`);
			offset += read;
		}
		return buffer;
	} finally {
		if (ownFd && !(fds && slot)) fs.closeSync(fd!);
	}
}
