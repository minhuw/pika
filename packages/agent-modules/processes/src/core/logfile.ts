import fs from "node:fs";
import type { LogQuery, LogRead } from "../types.ts";
import { compilePattern, displayLines } from "./text.ts";

const DEFAULT_TAIL = 50;
const MAX_TAIL = 500;
const DEFAULT_MAX_BYTES = 32 * 1024;
const TAIL_BLOCK = 64 * 1024;
const MAX_TAIL_SCAN = 8 * 1024 * 1024;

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

export class LogFile {
	readonly path: string;
	private readonly maxBytes: number;
	private fd: number | undefined;
	private currentStart = 0;
	private previousStart: number | undefined;
	private size = 0;

	constructor(filePath: string, maxBytes: number) {
		assertPosInt(maxBytes, "maxLogBytes");
		this.path = filePath;
		this.maxBytes = maxBytes;
	}

	get bytes(): number { return this.currentStart + this.size; }
	get retainedStart(): number { return this.previousStart ?? this.currentStart; }

	append(data: Buffer): void {
		for (let offset = 0; offset < data.length; ) {
			if (this.size >= this.maxBytes) this.rotate();
			const length = Math.min(this.maxBytes - this.size, data.length - offset);
			this.fd ??= openPrivateAppend(this.path);
			fs.writeSync(this.fd, data, offset, length);
			this.size += length;
			offset += length;
		}
	}

	close(): void {
		if (this.fd === undefined) return;
		fs.closeSync(this.fd);
		this.fd = undefined;
	}

	remove(): void {
		this.close();
		fs.rmSync(this.path, { force: true });
		fs.rmSync(`${this.path}.1`, { force: true });
	}

	read(query: LogQuery, ended: boolean): LogRead {
		const filter = query.filter === undefined ? undefined : compilePattern(query.filter, "filter");
		const maxBytes = query.maxBytes ?? DEFAULT_MAX_BYTES;
		assertPosInt(maxBytes, "maxBytes");
		const keep = (lines: string[]) => (filter ? lines.filter((line) => filter.test(line)) : lines);
		return query.cursor === undefined ? this.readTail(query.tail, maxBytes, keep, ended) : this.readFrom(query.cursor, maxBytes, keep, ended);
	}

	private readFrom(cursor: number, maxBytes: number, keep: (lines: string[]) => string[], ended: boolean): LogRead {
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
		const lines = take === 0 ? [] : keep(displayLines(trimNl(chunk.subarray(0, take))));
		return { lines, nextCursor: start + take, truncated, more: end < total };
	}

	private readTail(tail: number | undefined, maxBytes: number, keep: (lines: string[]) => string[], ended: boolean): LogRead {
		const wanted = Math.min(tail ?? DEFAULT_TAIL, MAX_TAIL);
		assertPosInt(wanted, "tail", tail);
		const total = this.bytes;
		let start = total;
		let raw: Buffer = Buffer.alloc(0);
		let lines: string[] = [];
		while (start > this.retainedStart && total - start < MAX_TAIL_SCAN) {
			const from = Math.max(this.retainedStart, start - TAIL_BLOCK);
			raw = Buffer.concat([this.range(from, start), raw]);
			start = from;
			lines = displayLines(trimNl(raw));
			if (start > this.retainedStart) lines = lines.slice(1);
			if ((lines = keep(lines)).length >= wanted) break;
		}
		lines = lines.slice(-wanted);
		let size = 0;
		let first = lines.length;
		while (first > 0 && size + Buffer.byteLength(lines[first - 1]!) + 1 <= maxBytes) size += Buffer.byteLength(lines[--first]!) + 1;
		const lastNl = raw.lastIndexOf(10);
		return { lines: lines.slice(first), nextCursor: ended ? total : lastNl < 0 ? start : start + lastNl + 1, truncated: false, more: false };
	}

	private range(from: number, to: number): Buffer {
		const parts: Buffer[] = [];
		if (this.previousStart !== undefined && from < this.currentStart) parts.push(readSlice(`${this.path}.1`, from - this.previousStart, Math.min(to, this.currentStart) - from));
		if (to > this.currentStart) {
			const begin = Math.max(from, this.currentStart);
			parts.push(readSlice(this.path, begin - this.currentStart, to - begin));
		}
		return Buffer.concat(parts);
	}

	private rotate(): void {
		this.close();
		fs.renameSync(this.path, `${this.path}.1`);
		this.previousStart = this.currentStart;
		this.currentStart += this.size;
		this.size = 0;
	}
}

function readSlice(filePath: string, position: number, length: number): Buffer {
	const buffer = Buffer.alloc(length);
	const fd = fs.openSync(filePath, "r");
	try {
		const read = fs.readSync(fd, buffer, 0, length, position);
		if (read !== length) throw new Error(`Short read from ${filePath}: ${read} of ${length} bytes at ${position}.`);
		return buffer;
	} finally {
		fs.closeSync(fd);
	}
}
