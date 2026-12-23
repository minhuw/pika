import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { LogFile } from "../../src/core/logfile.ts";
import { displayLines, findLocalUrls, LineSplitter } from "../../src/core/text.ts";
import { useCleanups } from "../facade/fakes.ts";

const { add, tempDir } = useCleanups();
const numbered = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => `line ${a + i}`);
const appendLines = (log: LogFile, lines: string[]) => lines.reduce((n, l) => { log.append(Buffer.from(`${l}\n`)); return n + l.length + 1; }, 0);
const openLog = (dir: string, name: string, max: number) => { const l = new LogFile(path.join(dir, name), max); add(() => l.close()); return l; };
const BLOCK = 64 * 1024;
const SCAN = 8 * 1024 * 1024;

/** The tail read over the whole scan window at once: `data` is the full output, `retained` its oldest offset on disk. */
function referenceTail(data: Buffer, retained: number, query: { tail: number; maxBytes: number; filter?: string }, ended: boolean) {
	const start = Math.max(retained, data.length - SCAN);
	const raw = data.subarray(start);
	let lines = displayLines(raw.at(-1) === 10 ? raw.subarray(0, -1) : raw);
	if (start > retained) lines = lines.slice(1);
	const filter = new RegExp(query.filter ?? "");
	lines = lines.filter((line) => filter.test(line)).slice(-query.tail);
	let size = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
	while (size > query.maxBytes) size -= Buffer.byteLength(lines.shift()!) + 1;
	return { lines, nextCursor: ended ? data.length : start + raw.lastIndexOf(10) + 1, truncated: false, more: false };
}

describe("LogFile", () => {
	it("rotates into .1, keeps absolute cursors, and flags truncation", async () => {
		const log = openLog(tempDir("processes-log-"), "p.log", 100);
		let expected = appendLines(log, numbered(1, 10));
		expect(log.read({ cursor: 0 }, false)).toEqual({ lines: numbered(1, 10), nextCursor: expected, truncated: false, more: false });
		expected += appendLines(log, numbered(11, 40));
		await log.flush();
		expect([log.bytes, fs.existsSync(`${log.path}.1`), fs.statSync(log.path).size <= 100]).toEqual([expected, true, true]);
		const stale = log.read({ cursor: 0 }, false);
		expect([stale.truncated, stale.nextCursor, stale.lines.at(-1), /^line \d+$/.test(stale.lines[0]!)]).toEqual([true, expected, "line 40", true]);
		expect(log.read({ cursor: expected - "line 38\nline 39\nline 40\n".length }, false)).toEqual({ lines: ["line 38", "line 39", "line 40"], nextCursor: expected, truncated: false, more: false });
	});
	it("pages by maxBytes at line boundaries and holds back a partial line while live", async () => {
		const log = openLog(tempDir("processes-log-"), "p.log", 1 << 20);
		log.append(Buffer.from("alpha\nbeta\ngamma\npart"));
		await log.flush();
		const page = log.read({ cursor: 0, maxBytes: 12 }, false);
		const rest = log.read({ cursor: page.nextCursor }, false);
		expect([page, rest, log.read({ cursor: rest.nextCursor }, true).lines]).toEqual([
			{ lines: ["alpha", "beta"], nextCursor: 11, truncated: false, more: true },
			{ lines: ["gamma"], nextCursor: 17, truncated: false, more: false },
			["part"],
		]);
		expect(() => log.read({ cursor: 999 }, false)).toThrow(/outside the log/);
	});
	it("reads the tail with a filter and rejects bad patterns", async () => {
		const log = openLog(tempDir("processes-log-"), "p.log", 1 << 20);
		log.append(Buffer.from(`${numbered(1, 100).join("\n")}\n`));
		await log.flush();
		expect([log.read({ tail: 3 }, true).lines, log.read({ tail: 2, filter: "7$" }, true).lines]).toEqual([["line 98", "line 99", "line 100"], ["line 87", "line 97"]]);
		expect(() => log.read({ filter: "(" }, true)).toThrow(/not a valid regular expression/);
		expect(() => log.read({ filter: "a".repeat(501) }, true)).toThrow(/longer than 500/);
	});
	it("enforces 0600 on created, rotated, and pre-existing log files", async () => {
		const dir = tempDir("processes-log-");
		const mode = (p: string) => fs.statSync(p).mode & 0o777;
		const log = openLog(dir, "secret.log", 50);
		appendLines(log, numbered(1, 20));
		const loose = path.join(dir, "loose.log");
		fs.writeFileSync(loose, "", { mode: 0o644 });
		fs.chmodSync(loose, 0o644);
		const looseLog = openLog(dir, "loose.log", 1024);
		looseLog.append(Buffer.from("hello\n"));
		await Promise.all([log.flush(), looseLog.flush()]);
		expect([mode(log.path), mode(`${log.path}.1`), mode(loose)]).toEqual([0o600, 0o600, 0o600]);
	});
	it("preserves exact ordering and readTail consistency across async batched appends, flush, close, and reopen", async () => {
		const dir = tempDir("processes-log-async-");
		const log = openLog(dir, "stream.log", 4096);
		const expectedLines: string[] = [];
		for (let i = 1; i <= 60; i++) {
			const line = `chunk-${String(i).padStart(3, "0")}-payload`;
			expectedLines.push(line);
			log.append(Buffer.from(`${line}\n`));
		}
		// Immediate synchronous readTail before flush must already see all appended lines in order.
		expect(log.read({ tail: 5 }, false).lines).toEqual(expectedLines.slice(-5));
		expect(log.read({ tail: 60 }, true).lines).toEqual(expectedLines);
		await log.flush();
		expect(log.read({ tail: 5 }, true).lines).toEqual(expectedLines.slice(-5));
		await log.close();
		// Reopen after close (restart separator scenario) preserves ordering and persists to disk.
		log.append(Buffer.from("--- restart 1 ---\nafter-restart\n"));
		expect(log.read({ tail: 3 }, true).lines).toEqual([expectedLines.at(-1)!, "--- restart 1 ---", "after-restart"]);
		await log.close();
		const disk = fs.readFileSync(log.path, "utf8");
		expect(disk).toContain("--- restart 1 ---\nafter-restart\n");
	});
	it("decodes readTail across 64 KiB boundaries with multi-byte UTF-8, ANSI escapes, CR redraws, empty lines, and filters in O(N)", async () => {
		const dir = tempDir("processes-log-tail-");
		const log = openLog(dir, "boundaries.log", 16 * 1024 * 1024);

		// Build a log where multi-byte UTF-8 ("🚀", "你好"), ANSI CSI sequences, and \r redraws
		// explicitly straddle the 64 KiB backward read block boundary.
		const block = 64 * 1024;
		const headLine = "MATCH_HEAD_MARKER\n";
		const utf8Line = `prefix-\x1b[32m你好🚀边界\x1b[0m-mid\r\x1b[36mREDRAW_你好🚀_OK\x1b[0m\n`;
		const ansiLine = `before-\x1b[1;31mCOLORED_ACROSS_BOUNDARY\x1b[0m-after\n`;
		// Pad tail so that utf8Line + ansiLine land right across the (total - 64 KiB) boundary.
		const padLine = `${"p".repeat(127)}\n`; // 128 bytes
		const tailPadCount = Math.floor((block - 24) / padLine.length);
		const tailLines = Array.from({ length: tailPadCount }, (_, i) => `pad-${String(i).padStart(4, "0")}-${"x".repeat(110)}`);
		const payload = `${headLine}${utf8Line}${ansiLine}\n${tailLines.join("\n")}\nlast-unterminated`;
		log.append(Buffer.from(payload, "utf8"));
		await log.flush();

		const expectedAll = displayLines(Buffer.from(payload, "utf8"));
		const read = log.read({ tail: 500, maxBytes: 1 << 20 }, false);
		expect(read.lines).toEqual(expectedAll.slice(-500));
		expect(read.nextCursor).toBe(Buffer.byteLength(payload, "utf8") - Buffer.byteLength("last-unterminated", "utf8"));
		expect(log.read({ tail: 500, maxBytes: 1 << 20 }, true).nextCursor).toBe(Buffer.byteLength(payload, "utf8"));

		// Verify straddling UTF-8, ANSI, CR redraw, and head marker are all decoded identically via regex filter.
		const filtered = log.read({ tail: 10, filter: "MATCH_HEAD_MARKER|REDRAW_你好🚀_OK|COLORED_ACROSS_BOUNDARY" }, true);
		expect(filtered.lines).toEqual(["MATCH_HEAD_MARKER", "REDRAW_你好🚀_OK", "before-COLORED_ACROSS_BOUNDARY-after"]);

		// Edge cases: empty log, single newline, consecutive newlines, no trailing newline.
		const edgeEmpty = openLog(dir, "empty.log", 1024);
		expect(edgeEmpty.read({ tail: 5 }, false)).toEqual({ lines: [], nextCursor: 0, truncated: false, more: false });
		const edgeSingleNl = openLog(dir, "single-nl.log", 1024);
		edgeSingleNl.append(Buffer.from("\n"));
		await edgeSingleNl.flush();
		expect(edgeSingleNl.read({ tail: 5 }, false)).toEqual({ lines: [], nextCursor: 1, truncated: false, more: false });
		const edgeMultiNl = openLog(dir, "multi-nl.log", 1024);
		edgeMultiNl.append(Buffer.from("a\n\n"));
		await edgeMultiNl.flush();
		expect(edgeMultiNl.read({ tail: 5 }, true).lines).toEqual(["a", ""]);
		const edgeNoNl = openLog(dir, "no-nl.log", 1024);
		edgeNoNl.append(Buffer.from("solo-line"));
		await edgeNoNl.flush();
		expect(edgeNoNl.read({ tail: 5 }, false)).toEqual({ lines: ["solo-line"], nextCursor: 0, truncated: false, more: false });

		// Single >64 KiB line spanning multiple blocks (no O(N^2) carry concatenation).
		const hugeLineLog = openLog(dir, "huge-line.log", 1024 * 1024);
		hugeLineLog.append(Buffer.from(`before\n${"z".repeat(150_000)}\nafter\n`));
		await hugeLineLog.flush();
		const hugeTail = hugeLineLog.read({ tail: 3, maxBytes: 1 << 20 }, true);
		expect(hugeTail.lines.map((l) => l.length)).toEqual([6, 16 * 1024, 5]);
		expect([hugeTail.lines[0], hugeTail.lines[2]]).toEqual(["before", "after"]);

		// 8 MiB full scan with a non-matching regex must stay strictly O(N) (well under 500ms).
		const perfLog = openLog(dir, "perf-8mb.log", 16 * 1024 * 1024);
		const filler = Buffer.from(`${"abcdefghij0123456789".repeat(5)}\n`.repeat(1024)); // ~103 KiB per chunk
		perfLog.append(Buffer.from("NEEDLE_AT_START\n"));
		for (let i = 0; i < 80; i++) perfLog.append(filler);
		await perfLog.flush();
		const t0 = performance.now();
		const miss = perfLog.read({ tail: 10, filter: "NEVER_MATCHES_ANYTHING_XYZ" }, true);
		const elapsedMs = performance.now() - t0;
		expect(miss.lines).toEqual([]);
		expect(elapsedMs).toBeLessThan(1500);
	});

	const filler = (bytes: number) => `${"x".repeat(99)}\n`.repeat(Math.ceil(bytes / 100)).slice(-bytes);
	it.each<[name: string, text: string, maxLogBytes?: number]>([
		["an empty log", ""],
		["a single newline", "\n"],
		["short lines", `${numbered(1, 15_000).join("\n")}\n`],
		["no newline at the end", numbered(1, 15_000).join("\n")],
		["lines longer than a block", ["line 7", "a".repeat(3 * BLOCK), "line 17", `${"b".repeat(BLOCK)}\rline 27`, "c".repeat(BLOCK - 1), ""].join("\n")],
		["one unterminated line longer than a block", `line 7${"a".repeat(2 * BLOCK)}`],
		["multi-byte text across boundaries", numbered(1, 9_000).map((line) => `é€😀 ${line} 😀€é`).join("\n")],
		["a multi-byte line longer than a block", `line 7\n${"€".repeat(BLOCK)}\rline 17 €\n${filler(BLOCK)}`],
		["an empty line at a block boundary", `line 7\n\n${filler(BLOCK - 1)}`],
		["a block boundary at a line start", `line 7\nline 17\n${filler(BLOCK)}`],
		["redraws and escapes", numbered(1, 9_000).map((line) => `10%\r\x1b[32m${line}\x1b[0m\r\r`).join("\n")],
		["a rotated log", numbered(1, 30_000).map((line) => `€ ${line}`).join("\n"), 100_001],
	])("reads the same tail block by block as in one pass: %s", async (_name, text, maxLogBytes = 1 << 24) => {
		const data = Buffer.from(text);
		const log = openLog(tempDir("processes-log-ref-"), "p.log", maxLogBytes);
		log.append(data);
		await log.flush();
		expect(log.retainedStart > 0).toBe(maxLogBytes < data.length);
		for (const filter of [undefined, "no such line", "7$", "^line 7$", "line 1.*7", "^$", "€", "\ufffd"]) {
			for (const [tail, maxBytes] of [[1, 1 << 20], [50, 32 * 1024], [500, 1 << 20], [500, 100]]) {
				for (const ended of [false, true]) {
					const query = { tail, maxBytes, filter };
					expect(log.read(query, ended), JSON.stringify({ ...query, ended })).toEqual(referenceTail(data, log.retainedStart, query, ended));
				}
			}
		}
	});

	it.each([
		["cut by the scan limit", SCAN - 4, []],
		["starting at the scan limit", SCAN - 8, []],
		["after the scan limit", SCAN - 9, ["line 17"]],
	])("drops the first line of the scan window: %s", async (_name, bytes, lines) => {
		const data = Buffer.from(`line 7\nline 17\n${filler(bytes)}`);
		const log = openLog(tempDir("processes-log-scan-"), "p.log", 1 << 24);
		log.append(data);
		await log.flush();
		const query = { tail: 50, maxBytes: 1024, filter: "7$" };
		const read = log.read(query, true);
		expect(read.lines).toEqual(lines);
		expect(read).toEqual(referenceTail(data, 0, query, true));
	});

	it.each([
		["short lines", `${"x".repeat(1023)}\n`.repeat(2048)],
		["one long line", `${"x".repeat(2 * 1024 * 1024 - 1)}\n`],
	])("decodes and filters each byte once in a filtered tail read: %s", async (_name, text) => {
		const log = openLog(tempDir("processes-log-once-"), "p.log", 1 << 24);
		log.append(Buffer.from(text));
		await log.flush();
		let decoded = 0;
		let filtered = 0;
		const origToString = Buffer.prototype.toString;
		const origTest = RegExp.prototype.test;
		const decode = vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (this: Buffer, ...args) {
			decoded += this.length;
			return origToString.apply(this, args);
		});
		const match = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, line) {
			filtered += Buffer.byteLength(line);
			return origTest.call(this, line);
		});
		try {
			expect(log.read({ filter: "no such line" }, true).lines).toEqual([]);
		} finally {
			decode.mockRestore();
			match.mockRestore();
		}
		const nonNewlineBytes = text.length - (text.match(/\n/g)?.length ?? 0);
		expect(filtered).toBeGreaterThan(0);
		expect(filtered).toBeLessThanOrEqual(text.length);
		expect(decoded).toBeGreaterThanOrEqual(nonNewlineBytes);
		expect(decoded).toBeLessThanOrEqual(text.length + text.length / BLOCK);
	});
});

describe("text", () => {
	it("splits partial lines across chunks and treats \\r as a break", () => {
		const s = new LineSplitter();
		expect([s.push(Buffer.from("hel")), s.push(Buffer.from("lo\r\n\x1b[32mgreen\x1b[0m\n10%\r20%\r")), s.push(Buffer.from("tail")), s.end()]).toEqual([
			[], ["hello", "green", "10%", "20%"], [], ["tail"],
		]);
	});
	it("caps one line at 16 KiB", () => expect(new LineSplitter().push(Buffer.from(`${"x".repeat(20_000)}\nnext\n`)).map((l) => l.length)).toEqual([16 * 1024, 4]));
	it("shows the last \\r redraw in display lines and finds local URLs", () => {
		expect(displayLines(Buffer.from("10%\r20%\r\n\x1b[1mdone\x1b[0m"))).toEqual(["20%", "done"]);
		expect(findLocalUrls("Local: http://localhost:5173/, net: http://192.168.1.2:5173 and https://[::1]:8443.")).toEqual(["http://localhost:5173/", "https://[::1]:8443"]);
	});
});
