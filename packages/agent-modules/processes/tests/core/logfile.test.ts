import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LogFile } from "../../src/core/logfile.ts";
import { displayLines, findLocalUrls, LineSplitter } from "../../src/core/text.ts";
import { useCleanups } from "../facade/fakes.ts";

const { add, tempDir } = useCleanups();
const numbered = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => `line ${a + i}`);
const appendLines = (log: LogFile, lines: string[]) => lines.reduce((n, l) => { log.append(Buffer.from(`${l}\n`)); return n + l.length + 1; }, 0);
const openLog = (dir: string, name: string, max: number) => { const l = new LogFile(path.join(dir, name), max); add(() => l.close()); return l; };

describe("LogFile", () => {
	it("rotates into .1, keeps absolute cursors, and flags truncation", () => {
		const log = openLog(tempDir("processes-log-"), "p.log", 100);
		let expected = appendLines(log, numbered(1, 10));
		expect(log.read({ cursor: 0 }, false)).toEqual({ lines: numbered(1, 10), nextCursor: expected, truncated: false, more: false });
		expected += appendLines(log, numbered(11, 40));
		expect([log.bytes, fs.existsSync(`${log.path}.1`), fs.statSync(log.path).size <= 100]).toEqual([expected, true, true]);
		const stale = log.read({ cursor: 0 }, false);
		expect([stale.truncated, stale.nextCursor, stale.lines.at(-1), /^line \d+$/.test(stale.lines[0]!)]).toEqual([true, expected, "line 40", true]);
		expect(log.read({ cursor: expected - "line 38\nline 39\nline 40\n".length }, false)).toEqual({ lines: ["line 38", "line 39", "line 40"], nextCursor: expected, truncated: false, more: false });
	});
	it("pages by maxBytes at line boundaries and holds back a partial line while live", () => {
		const log = openLog(tempDir("processes-log-"), "p.log", 1 << 20);
		log.append(Buffer.from("alpha\nbeta\ngamma\npart"));
		const page = log.read({ cursor: 0, maxBytes: 12 }, false);
		const rest = log.read({ cursor: page.nextCursor }, false);
		expect([page, rest, log.read({ cursor: rest.nextCursor }, true).lines]).toEqual([
			{ lines: ["alpha", "beta"], nextCursor: 11, truncated: false, more: true },
			{ lines: ["gamma"], nextCursor: 17, truncated: false, more: false },
			["part"],
		]);
		expect(() => log.read({ cursor: 999 }, false)).toThrow(/outside the log/);
	});
	it("reads the tail with a filter and rejects bad patterns", () => {
		const log = openLog(tempDir("processes-log-"), "p.log", 1 << 20);
		log.append(Buffer.from(`${numbered(1, 100).join("\n")}\n`));
		expect([log.read({ tail: 3 }, true).lines, log.read({ tail: 2, filter: "7$" }, true).lines]).toEqual([["line 98", "line 99", "line 100"], ["line 87", "line 97"]]);
		expect(() => log.read({ filter: "(" }, true)).toThrow(/not a valid regular expression/);
		expect(() => log.read({ filter: "a".repeat(501) }, true)).toThrow(/longer than 500/);
	});
	it("enforces 0600 on created, rotated, and pre-existing log files", () => {
		const dir = tempDir("processes-log-");
		const mode = (p: string) => fs.statSync(p).mode & 0o777;
		const log = openLog(dir, "secret.log", 50);
		appendLines(log, numbered(1, 20));
		const loose = path.join(dir, "loose.log");
		fs.writeFileSync(loose, "", { mode: 0o644 });
		fs.chmodSync(loose, 0o644);
		openLog(dir, "loose.log", 1024).append(Buffer.from("hello\n"));
		expect([mode(log.path), mode(`${log.path}.1`), mode(loose)]).toEqual([0o600, 0o600, 0o600]);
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
